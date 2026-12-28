import { installShieldWindowProvider } from './lib/adapter/shieldWindowProvider';

// Announce Bread (Burner Shield) via EIP-6963 without clobbering window.ethereum.
try {
  installShieldWindowProvider({ setWindowEthereumIfOptedIn: false });
} catch (error) {
  console.error(error);
}
