# Changelog

## 1.1.0

### Added

- Mac Info shows the startup disk's health and warns when the disk is failing
- Mac Info shows the startup disk's wear, spare blocks, data written, data errors and temperature, where macOS shares them

## 1.0.0

First release.

### Added

- A ⌘ button on your Macs in the host list: Sleep, Wake, Restart, Shut Down and Mac Info
- Sleep closes every Termix connection to the Mac and holds off background connections until you wake it, so the Mac stays asleep
- Sleep, Restart and Shut Down ask for the Mac user's password and use it once. An optional sudoers line skips the password.
- On supported Macs with FileVault, Restart and Unlock brings the Mac back unlocked
- Pick your Macs in Settings, with Find Macs, or by tagging them `macos`, `mac` or `darwin`
