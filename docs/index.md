Mac Manager adds a ⌘ (Command) button to the Macs in your host list. From it you can put a Mac to sleep, wake it, restart it, shut it down, or open a tab with its details.

## Turn it on

1. Install Mac Manager. It needs Termix 26.11.3 or later.
   - From the community registry: as an admin, turn on the community registry in Plugins, Registries. Mac Manager then shows in the Plugins tab. Install it, check what it asks for and agree.
   - From a `.tmxplug` file: as an admin, turn on **Plugin developer mode** in Admin settings, under General. The Plugins tab then has **Install from file**. Pick the file, check what it asks for and agree. Then turn developer mode off again. A server with `TERMIX_REQUIRE_SIGNED_PLUGINS` set never installs plugins from files.
2. Tell it which hosts are Macs, in any of these ways:
   - In Settings, open **Mac Manager** and turn on the switch for each Mac. The list shows every SSH host you can edit. **Find Macs** connects once to each of them and asks which system it runs, then **Turn on Mac management** turns it on for the Macs it found.
   - In a host's editor, switch to the advanced view, then under SSH open **Mac Manager** and turn on **Mac management**.
   - Tag the host `macos`, `mac` or `darwin`. Tagged hosts get the button with no other setup.

The ⌘ button then shows on those hosts, for everyone who can use the host. Nothing is installed on the Mac.

## What each Mac needs

- **Remote Login** on (System Settings, General, Sharing), and the host saved in Termix with SSH working. Mac Manager signs in with the host's saved credentials, as a terminal does.
- For Sleep, Restart and Shut Down, the user Termix signs in as must be an **administrator** on the Mac: these use `sudo`.
- For Wake, **Wake for network access** on (System Settings, Energy, or Battery then Options on a laptop). Mac Info shows it. Ethernet works best.
- For Restart and Unlock, the user must be able to unlock FileVault.

## Your password for Sleep, Restart and Shut Down

These three run with `sudo` on the Mac, so they ask for the password of the user Termix signs in as. The Mac's tab opens with a password field (or shows it, if it's open already). The password goes to the Mac once, straight to `sudo` on its standard input, so it never shows in a command line or a process list. Termix doesn't save it and it isn't logged. A wrong password changes nothing on the Mac.

### Optional: skip the password

If you'd rather not type it each time, open **Mac Info** on the Mac. Under **Skip the password (optional)**, expand **Rather not type the password each time?**. It shows a command made for that Mac's user, with a **Copy** button. Paste it once into Terminal on the Mac. It asks for your password one last time, checks the new rule with `visudo`, then lets that user run only `pmset sleepnow`, `shutdown -r now` and `shutdown -h now` with `sudo` without a password. Then press **Refresh**. From then on these three only ask "are you sure?".

To undo it, run `sudo -u root rm /etc/sudoers.d/termix-mac-manager`.

## Use it

- **Sleep** asks for the password (or only "are you sure?", see above), then puts the Mac to sleep a few seconds later. Termix closes every connection it holds to the Mac, for all users, and stops connecting to it in the background, because any SSH connection wakes a sleeping Mac. The host gets an **Asleep** badge.
- **Wake** connects to the Mac over SSH, which wakes it, then wakes it fully so it doesn't fall back asleep. It can take up to a minute. Opening a terminal to a sleeping Mac also wakes it and clears the badge.
- **Restart** and **Shut Down** ask the same way. After a shut down, someone has to press the Mac's power button to turn it on again.
- **Before choosing Restart with FileVault on**, check how you will unlock the disk. Unlocking over SSH requires Apple silicon, macOS 26 or later, Remote Login, and either Ethernet or a previously joined Wi-Fi network that uses WPA2 or no password. If any requirement is missing, arrange for someone at the Mac to unlock it after a plain restart, or choose **Restart and Unlock** if offered. Restart's window warns when only someone at the Mac can unlock it.
- **To unlock a supported Mac over SSH after a plain restart**, open a Termix terminal to the host. **Mac Info** also offers **Open terminal** when key sign-in is refused. Enter the Mac user's FileVault password at the terminal prompt. Once the Mac finishes starting up, reconnect if needed.
- **Restart and Unlock** avoids that wait, on Macs that support it (`fdesetup supportsauthrestart`). On those Macs with FileVault on, Restart's window has two buttons: **Restart** and **Restart and Unlock**. Restart and Unlock always needs the password, which has to be one that unlocks FileVault. macOS (`fdesetup authrestart`) then unlocks the disk by itself this one time, so the Mac comes back all the way. Until the restart, macOS keeps an unlock key in memory: that's how Apple's own updates restart a FileVault Mac. Where the optional sudoers line covers Restart, the window still opens on these Macs so you can choose, and plain Restart needs no password.
- **Mac Info** shows the model, chip, memory, macOS version, uptime, battery, free disk, disk health, FileVault, sleep settings and the startup disk's wear, and can ask the Mac which software updates it has waiting. Nothing is installed.
- **Disk health** is the startup disk's own SMART check, the status Disk Utility shows. **Failing** means the disk itself reports a serious problem: back up the Mac. A disk that doesn't report it, such as a USB disk, shows no disk health.
- **Startup disk** shows what the disk's own log says, read with `diskutil` (no `sudo`, nothing to install):
  - **Wear**: how much of the disk's rated write life is used. Past 100% the disk may still work, but it's past what the maker promises.
  - **Spare blocks**: the spare space left to replace worn-out blocks.
  - **Data written**: everything written to the disk over its life.
  - **Data errors**: data the disk couldn't recover. Anything but **None** is a reason to back up.
  - **Temperature** of the disk.

  Wear past 100%, spare blocks below the disk's own threshold and any data error show as warnings. The section shows only where macOS shares the log (the SSDs in recent Macs). Others show disk health alone.

## Who can do what

- Mac Info and Wake need the **Use Mac Manager** permission (every user has it by default) and connect access to the host.
- Sleep, Restart and Shut Down also need edit access to the host, because they affect everyone connected to it. On a host shared with you to connect only, the ⌘ menu has just Wake and Mac Info.
- Turning Mac management on or off for a host also needs edit access to it.

## What Mac Manager is allowed to do

Termix shows this list when you install it.

- **Read your host list** (`hosts:read`), to know which hosts are Macs.
- **Sign in to your hosts over SSH** with their saved credentials (`ssh:connect`, `credentials:use`), to run its short scripts on the Mac. It never sees the saved passwords or keys.
- **Hold off connections to a sleeping Mac** (`hosts:connect-policy`). After Sleep it closes Termix's connections to that Mac, for all users, and turns down background connections and status checks until the Mac wakes.
- **Keep its own small store** (`kv:own`): which Macs it put to sleep.
- **Answer its own requests** (`network:serve`) from the Mac tab and the ⌘ menu, inside Termix. It opens no other network connections.
- **Add the ⌘ button, the Mac tab and the settings page** (`ui:surface`).

## Good to know

- Wake sends no Wake-on-LAN packet. It connects over SSH, which wakes a sleeping Mac when **Wake for network access** is on and its network supports it. A Mac that's shut down doesn't wake this way.
- Remote desktop sessions to the Mac are not closed by Sleep yet, so close those yourself.
- A Termix desktop app keeps its own connections and its own list of sleeping Macs. Putting a Mac to sleep from the web doesn't close the desktop app's connections to it.
- If someone wakes the Mac at its keyboard, the badge stays until you press **Wake** or open a terminal to it, and until then Termix leaves the Mac alone.
