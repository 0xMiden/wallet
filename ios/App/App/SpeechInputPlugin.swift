import AVFoundation
import Capacitor
import Foundation
import Speech

/// Turns speech into text for the helper card.
///
/// Recognition runs on the device whenever the language supports it; otherwise iOS uses Apple's speech service, as its
/// own dictation does. No audio is stored, and only the transcript reaches JavaScript.
///
/// Listening ends by itself after a pause, when the app leaves the screen, or on `stop`. Every start that resolves is
/// followed by exactly one `end` event, unless `cancel` was called.
@objc(SpeechInputPlugin)
public class SpeechInputPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SpeechInputPlugin"
    public let jsName = "SpeechInput"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise)
    ]

    /// A pause this long after the last word ends the request.
    private static let pauseSeconds: TimeInterval = 1.6
    /// With no word at all, listening gives up after this long.
    private static let silenceSeconds: TimeInterval = 8

    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var timer: Timer?
    private var transcript = ""
    /// Counts sessions, so a late callback of an ended one is ignored.
    private var session = 0
    private var listening = false
    /// Tracks whether `AVAudioSession.setActive(true)` succeeded, even if engine startup fails before `listening`.
    private var sessionActive = false
    /// The start that may still listen. A cancel, backgrounding, or newer start withdraws it.
    private var pendingStart: UUID?
    private var pendingCall: CAPPluginCall?

    public override func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appLeftScreen),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
    }

    @objc func start(_ call: CAPPluginCall) {
        guard let recognizer = recognizer(for: call) else {
            call.reject("Speech recognition does not support this language", "UNAVAILABLE")
            return
        }
        let ticket = UUID()
        DispatchQueue.main.async {
            self.withdrawPendingStart()
            self.tearDown()
            self.pendingStart = ticket
            self.pendingCall = call
            SFSpeechRecognizer.requestAuthorization { status in
                DispatchQueue.main.async {
                    guard self.pendingStart == ticket else { return }
                    guard status == .authorized else {
                        self.clearPendingStart()
                        call.reject("Speech recognition is not allowed", "DENIED")
                        return
                    }
                    AVAudioSession.sharedInstance().requestRecordPermission { granted in
                        DispatchQueue.main.async {
                            guard self.pendingStart == ticket else { return }
                            self.clearPendingStart()
                            guard granted else {
                                call.reject("The microphone is not allowed", "DENIED")
                                return
                            }
                            self.listen(with: recognizer, call: call)
                        }
                    }
                }
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.withdrawPendingStart()
            self.finish()
            call.resolve()
        }
    }

    @objc func cancel(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.withdrawPendingStart()
            self.tearDown()
            call.resolve()
        }
    }

    @objc private func appLeftScreen() {
        DispatchQueue.main.async {
            self.withdrawPendingStart()
            self.finish()
        }
    }

    private func clearPendingStart() {
        pendingStart = nil
        pendingCall = nil
    }

    private func withdrawPendingStart() {
        let superseded = pendingCall
        clearPendingStart()
        superseded?.reject("Listening was cancelled", "CANCELLED")
    }

    /// The user's own regional voice of the app's language when they have one (en-IN rather than en-US).
    private func recognizer(for call: CAPPluginCall) -> SFSpeechRecognizer? {
        let language = (call.getString("language") ?? "en").replacingOccurrences(of: "_", with: "-")
        let base = language.split(separator: "-").first.map(String.init) ?? language
        let regional = Locale.preferredLanguages.first { $0 == base || $0.hasPrefix(base + "-") }
        let supported = Set(SFSpeechRecognizer.supportedLocales().map(\.identifier))
        let candidates = [language.contains("-") ? language : regional, language, regional, base == "en" ? "en-US" : nil].compactMap { $0 }
        if let match = candidates.first(where: { supported.contains($0) }) {
            return SFSpeechRecognizer(locale: Locale(identifier: match))
        }
        guard let sibling = supported.sorted().first(where: { $0.hasPrefix(base + "-") }) else { return nil }
        return SFSpeechRecognizer(locale: Locale(identifier: sibling))
    }

    private func listen(with recognizer: SFSpeechRecognizer, call: CAPPluginCall) {
        tearDown()
        guard recognizer.isAvailable else {
            call.reject("Speech recognition is not available right now", "FAILED")
            return
        }
        session += 1
        let current = session
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition

        var installedTap = false
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audio.setActive(true, options: .notifyOthersOnDeactivation)
            sessionActive = true
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            // A tap on an input with no format (no microphone attached) traps instead of throwing.
            guard format.sampleRate > 0, format.channelCount > 0 else {
                tearDown()
                call.reject("No microphone was found", "FAILED")
                return
            }
            input.removeTap(onBus: 0)
            installedTap = true
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                request.append(buffer)
            }
            engine.prepare()
            try engine.start()
            self.request = request
        } catch {
            if installedTap { self.request = request }
            tearDown()
            call.reject("The microphone could not start", "FAILED")
            return
        }

        listening = true
        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self, self.listening, self.session == current else { return }
                if let result {
                    self.transcript = result.bestTranscription.formattedString
                    self.notifyListeners("transcript", data: ["text": self.transcript])
                    if result.isFinal {
                        self.finish()
                        return
                    }
                    if !self.transcript.isEmpty { self.endAfter(Self.pauseSeconds) }
                }
                if error != nil { self.finish() }
            }
        }
        endAfter(Self.silenceSeconds)
        call.resolve()
    }

    private func endAfter(_ seconds: TimeInterval) {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: seconds, repeats: false) { [weak self] _ in
            self?.finish()
        }
    }

    private func finish() {
        guard listening else { return }
        let text = transcript
        tearDown()
        notifyListeners("end", data: ["text": text])
    }

    private func tearDown() {
        timer?.invalidate()
        timer = nil
        let shouldDeactivate = listening || engine.isRunning || sessionActive
        listening = false
        sessionActive = false
        transcript = ""
        if engine.isRunning { engine.stop() }
        if request != nil { engine.inputNode.removeTap(onBus: 0) }
        request?.endAudio()
        request = nil
        task?.cancel()
        task = nil
        if shouldDeactivate {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
}
