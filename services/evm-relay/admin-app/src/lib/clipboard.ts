/** Copy a text to the clipboard. False when the browser refused (no permission, or an insecure origin). */
export async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
