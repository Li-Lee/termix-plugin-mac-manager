# Mac Manager for Termix

A [Termix](https://github.com/Termix-SSH/Termix) plugin that adds a ⌘ (Command) button to the Macs in your host list: **Sleep**, **Wake**, **Restart**, **Shut Down** and **Mac Info**.

- **Sleep that sticks.** Any SSH connection wakes a sleeping Mac, and Termix keeps several open (terminals, monitors, status checks). Sleep closes all of them and holds off background work and status checks until you wake the Mac.
- **Wake over SSH.** With **Wake for network access** on, connecting over SSH wakes the Mac, and Mac Manager wakes it fully so it doesn't fall back asleep. No Wake-on-LAN needed.
- **Nothing to install on the Mac.** Sleep, Restart and Shut Down ask for the Mac user's password and hand it to `sudo` once. It's never saved. A sudoers line that skips the password is there for those who want it.
- **FileVault aware.** Restart says when the Mac will wait to be unlocked, and Mac Info offers a terminal to unlock it. On supported Macs, Restart's window also offers **Restart and Unlock**, which brings a FileVault Mac back all the way.
- **Mac Info.** Model, chip, memory, macOS version, uptime, battery, free disk, disk health and wear, FileVault, sleep settings and waiting software updates.
- **Pick your Macs in one place.** In Settings, open **Mac Manager** and select **Find Macs** to scan the SSH hosts you can edit. Select **Turn on Mac management** to enable the Macs it found, or use an individual host's switch. Hosts tagged `macos`, `mac` or `darwin` get the button automatically.

Needs Termix 26.11.3 or later. How to set it up and use it: [docs/index.md](docs/index.md).

## Development

You need Node 24.

```bash
npm install
npm test
npm run typecheck
npm run build
npm run validate
npm run pack        # writes mac-manager-<version>.tmxplug
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0
