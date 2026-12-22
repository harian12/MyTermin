const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
const path = require('path');

const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
if (!password) {
  console.error('Error: TAURI_SIGNING_PRIVATE_KEY_PASSWORD environment variable is required.');
  process.exit(1);
}

const keyPath = path.join(os.homedir(), '.tauri', 'mytermin.key');
if (!fs.existsSync(keyPath)) {
  console.error(`Error: Signing key not found at ${keyPath}`);
  process.exit(1);
}
const keyContent = fs.readFileSync(keyPath, 'utf8').trim();

const version = require('../package.json').version;
const targetFile = path.resolve(`src-tauri/target/release/bundle/nsis/MyTermin_${version}_x64-setup.exe`);
if (!fs.existsSync(targetFile)) {
  console.error(`Error: Target installer not found at ${targetFile}`);
  process.exit(1);
}
console.log('Signing:', targetFile);

const env = {
  ...process.env,
  TAURI_SIGNING_PRIVATE_KEY: keyContent,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
};

const res = execSync(`npm.cmd exec -- tauri signer sign "${targetFile}"`, { env, encoding: 'utf8' });
console.log('Output:\n', res);

// Cek apakah .sig file terbentuk
const sigPath = targetFile + '.sig';
if (fs.existsSync(sigPath)) {
  console.log('Signature generated at:', sigPath);
  console.log('Signature:', fs.readFileSync(sigPath, 'utf8').trim());
} else {
  // Jika output string adalah signature
  fs.writeFileSync(sigPath, res.trim(), 'utf8');
  console.log('Wrote signature to:', sigPath);
}
