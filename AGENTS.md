# AGENTS.md

This repo is a [Termix](https://github.com/Termix-SSH/Termix) plugin. These notes are for AI coding tools.

## Read first

Before changing anything, read `node_modules/@termix-ssh/plugin-sdk/PLUGIN-GUIDE.md`. It covers the
manifest, backend, database, frontend, UI, testing, releasing and submitting to the community registry,
and it matches the SDK version installed here. If it is missing, run `npm install`. If it is still missing,
the SDK is older than 1.0.6: run `npm install -D @termix-ssh/plugin-sdk@latest` or read
https://docs.termix.site/develop instead.

If the guide and the SDK's TypeScript types disagree, the types are right.

## Commands

```bash
npm run build        # bundle into dist/
npm test             # run the tests
npm run typecheck    # type check
npm run validate     # check manifest.json, migrations, changelog and docs
npm run pack         # write <id>-<version>.tmxplug
npm run format       # format with Prettier
```

`npx termix-plugin dev --server <url> --key <tmx_...>` installs the plugin on a Termix server with
developer mode on and reinstalls it on every save. Don't start it unless the user asks.

## The plugin process

The backend runs in its own Node process (plugin API 2). It reaches Termix only through `ctx`, can read only
its own folder and opens no sockets or child processes unless a capability grants it. List every
`ctx.schedule.every` id, `ctx.events.on` topic and `ctx.registry.provide` key in the manifest's `sandbox`
block, await `services.get` and `registry.consume`, and pass only plain data to `ctx`. The tests run with
`createMockCtx({ sandbox: true })`, which applies the same rules. The guide's "The plugin process" section
has the details.

The frontend runs in a sandboxed frame that reaches only its own routes. `tests/frontend/frame.test.ts`
(`checkFrameApp`) and `frame-views.test.ts` (`checkFrameViews`) fail when the plugin registers or reads
something a frame can't. Keep both. The guide's "Frames" section has the rules.

## Done means

- `npm test`, `npm run typecheck`, `npm run validate`, `npm run build` and `npm run format:check` pass
- New UI text is in `locales/en.json`, new routes have an `@openapi` block and a test
- New routes and sockets have an entry in `authz.json` (the guide's "Authorization table" section)
- `docs/` and the section below still match what the plugin does
- User facing changes are in `CHANGELOG.md` under the version they ship in

## About this plugin

Keep this section current when the plugin changes: what it does, how it is put together, decisions that
aren't obvious from the code, and anything that has bitten you before.

- What it does: a ⌘ button (lucide `Command`, host action with `items`) on Macs: Sleep, Wake, Restart, Shut Down,
  Mac Info. Restart's window adds a Restart and Unlock button on Macs with FileVault on that support it.
  A Mac tab with details, the sudo setup command and software updates. A `custom` user-scope setting
  (`FindMacs.tsx`, component `find-macs`) lists every SSH host the person can edit (`useHosts()`) with its switch,
  plus Find Macs. User scope so every user gets the page (core shows admin-scope pages only to admins). Core draws a
  custom field with no label, so the component carries its own hint. A switch posts `/enable` with `enabled`, then
  calls `hostsSaved()` (`src/frontend/hosts-refresh.ts`). Find Macs posts `/scan` with the ids of the rows it lists,
  in batches of `MAX_HOST_IDS` (500, the routes' limit; `batches` in `src/frontend/api.ts`, same for `/enable`).
  `/enable` answers only the hosts it changed (it skips any the person can no longer edit), so after every save the
  switches of the hosts not in that answer go back, with a toast that says so (`find.skippedHost`,
  `find.skipped`). Find Macs shows its "Turned on" toast only when it turned some on. When a later batch fails,
  `setEnabled` still answers the hosts earlier batches saved: their switches stay as set, and the host list
  reloads so their ⌘ button shows.
- The ⌘ button shows only once the shell reloads its host list. `notifyHostsChanged()` starts a reload, but in Termix
  26.11.3 it doesn't clear the shell's 10 s host cache (only `ssh-hosts:changed`, `hosts:refresh` and sync do, and a
  frame can't fire those). So the reload can get the old list, and nothing reloads again until the page is
  refreshed. The background frame (private action `mac-manager.hosts-saved`) tells the shell again at 2.5, 5, 7.5
  and 11 s, past the cache. It lives on after the settings page closes (frames stop after 15 s idle).
- Which hosts are Macs: the host switch `enableMac` or a tag in `MAC_TAGS` (`macos`, `mac`, `darwin`, in
  `src/shared/mac.ts`). Every script checks `uname -s` = Darwin again before acting. A route for a host that is
  neither answers 409 `not-enabled`.
- Scripts go to `/bin/sh -s` on stdin (`src/backend/scripts.ts`), so the login shell never parses them. Commands
  that must go in the SSH command string (the password ones) are one `/bin/sh -c '...'` line: csh and tcsh refuse a
  newline inside quotes.
- Access: `hostFor(hostId, level)` in `routes.ts`. Mac Info, the sudo check, updates and Wake need connect access.
  Sleep, Restart and Shut Down need edit access, and someone with only connect access gets 403 `no-edit-access`
  (404 when they have no access at all). The frontend hides those three for a shared host whose `permissionLevel` is
  `connect` or `view` (`canEditHost` in `src/frontend/api.ts`), in the menu and in the Mac tab. The menu's `items`
  get the host record, which carries the share level, so the cache below is fine.
- Errors: every expected failure is a 4xx (`Refusal`), so it never counts against the plugin's error budget.
  `failureOf` (`src/frontend/api.ts`) shows the plugin's own text with the host's name for `unreachable`, `timeout`,
  `not-mac`, `not-enabled`, `no-edit-access`, `sign-in-refused` and `not-found` (locale `error.<code>`), and keeps the
  route's words in `detail`, which only the Mac tab's error panel shows. A `failed` command's output follows the
  "Couldn't ..." text.
- Sleep: the script starts `sudo -n pmset sleepnow` detached, 3 s later. The route then marks the host asleep
  (kv `asleep`) and calls `ctx.hosts.connectPolicy.disconnect`. The connect policy (`src/backend/asleep.ts`,
  `probes: true`) then refuses background connections and status checks to that host. Reason: any TCP connect
  to a sleeping Mac's SSH port wakes it (Bonjour sleep proxy, NIC offload), and an open SSH session's keepalives
  wake it within about 30 s. Our own connections (`origin === pluginId`) and interactive ones get through, and an
  interactive one clears the mark. Wake clears the mark before the Mac check, and `/enable` with `enabled: false`
  clears it for an untagged host, so a host that stopped being a Mac never stays marked.
- The badge (`src/frontend/asleep-store.ts`) lives in the background frame. A Mac tab's Sleep or Wake runs in the
  tab's frame, so `setAsleep` also calls the private action `mac-manager.asleep-changed`, which updates the
  background frame's copy at once (otherwise the badge waits for the next 60 s poll).
- Wake has no magic packet on purpose: that needs `network:sockets` (high risk). An SSH connect wakes the Mac
  (measured: the first SYN wakes it, SSH answers about 10 s later). `ctx.ssh.exec` passes no timeout to the connect,
  so Termix caps each connect at 30 s and `overrides.readyTimeout` has no effect. So Wake tries twice, with 20 s for
  the script, then `caffeinate -u` for a full wake (a connect alone gives a dark wake). The script fails when
  caffeinate does, so a Mac left in a dark wake is never reported awake. Find Macs likewise asks 4 hosts at a time,
  since a host that is off takes the full 30 s.
- The shell caches a framed plugin's `when` and `items` answers per host and asks again only when the host
  record changes. So the menu depends only on the host, and the sleeping state is a badge (`useValue` hook).
- Sudo, by default with the person's password: the route gets `{ password }`, and `passwordSudoCommand` reads it
  from stdin with the `read` builtin and pipes it to `sudo -k -S` with `printf`, so it is in no argv and nowhere on
  disk. Never log it, put it in an error, an audit line or kv. The root shell prints `SUDO_OK` once sudo took it,
  then starts the action detached. `sudoRefusal` maps sudo's stderr to `wrong-password` or `not-sudoer`, and
  anything else is a plain `failed`. `tests/backend/password-command.test.ts` runs the real command under sh, zsh
  and tcsh (when installed) with a stand-in sudo, never with the real commands (`pmset sleepnow` would put the
  test machine to sleep).
- Reading the host's saved sudo password (`ctx.ssh.resolveHost(...).sudoPassword`, as Package Manager does) needs
  `credentials:read`, which is "critical" and hands over every SSH secret too. Deliberately not used.
- Every sudo call names root, `sudo -u root`: the check, the detached call, the password path, Restart and Unlock
  and the sudoers setup command. A sudoers `Defaults runas_default=<user>` makes plain `sudo` run as that user (seen
  with real sudo): the check judged the wrong entry, and the password path ran as that user and reported success.
  The test stand-ins for sudo answer nothing without `-u root`.
- The optional sudoers line allows exactly the three commands in `SUDO_COMMANDS`. Whether a command needs no
  password is sudo's own answer, never a guess: `sudo -n -ll <command>` prints the one entry sudo picked for that
  command, and its `Options:` line says `!authenticate` when no password is needed (`SUDO_NOPASSWD`, which prints
  `sudo_nopasswd=<action>`; `sudoSetup` reads those). Anything else, including an entry with no Options line (macOS's
  `%admin ALL = (ALL) ALL`) or no entry at all, means a password. sudo does the matching: aliases, folders like
  `/usr/bin/`, run-as lists like `(ALL, !root)`, the last match winning. The plugin had its own sudoers parser
  until two reviews in a row found rules it read wrong. sudo before 1.9.15 (older macOS) prints only the command for
  `-ll`, not the entry: the script then says `sudo_listed` and emits each `sudo -l` rule as `sudo_rule`.
  `listedRulesAllow` walks backward past unrelated literal commands and past entries whose run-as users are plain
  names other than root (every call is `-u root`, so they can't match). A matching NOPASSWD grant as root allows
  the action; a password rule or an entry it cannot resolve means a password. Checked against real sudo 1.9.13 and
  1.9.16 (13 setups): it never calls an action passwordless that sudo would ask a password for. The script first tries
  `sudo -n -l` and asks nothing more if that fails. Getting this wrong is costly:
  Sleep's detached `sudo -n` can't report a refusal, and the route has already cut every connection and marked the
  host asleep. `tests/backend/sudo-listing.ts` holds what real sudo printed for each setup, and
  `sudo-check.test.ts` runs the real script against it.
- The setup command (`sudoersInstallCommand`) writes the line to a fresh `mktemp` file (never a fixed `/tmp` name
  another account could plant), checks it with `visudo -cf`, installs it with `install -m 440 -o root -g wheel`
  and always deletes the temp file. One `/bin/sh -c` line, so it works pasted into any shell.
- A frame can only draw in its own surfaces, and host menu items run in the invisible background frame. So the menu
  hands a password ask to the host's Mac tab (`src/frontend/password-asks.ts`): it opens the tab, and the tab
  listens through the private action `mac-manager.ask-password`, passing a callback (functions in action arguments
  arrive as references back to the calling frame). The test kit stubs `invokeAction`, and `tests/frontend` wires
  it. Each Mac tab registers with its `isVisible`. An ask goes to the host's Mac tab on screen without opening
  anything. With none on screen, the menu opens the tab and the ask waits until one shows. Always open the tab with
  `{ forceNewTab: false }` (`openMacTab`): the host layouts' row shell turns `openTab` into a new tab when the host
  click setting is "new tab" (`forceNewTab: options?.forceNewTab ?? !focusExistingTab`). Without it a second Mac
  tab opens while the dialog shows in the first.
- FileVault: after a restart the Mac's SSH turns down the key (authorized_keys is on the locked disk) and asks for a
  password, which unlocks the disk. Plugin connections then fail with ssh2's "All configured authentication methods
  failed". `runOn` maps that to `sign-in-refused`, and the Mac tab offers `app.tabs.connectHost` so Termix's own
  password prompt can unlock it (the log shows the prompt, a handshake timeout while the Mac finishes starting, one
  more auth failure, then a normal key login).
- FileVault state comes from `fdesetup status` and `fdesetup supportsauthrestart` (no root), in the info script and
  in `SUDO_RULES_SCRIPT` (the menu's check, `GET /hosts/:id/sudo`). The menu's items can't depend on it (cached per
  host), so Restart and Unlock is a button in the action dialog (`PasswordDialog`), shown when `canUnlock`. On those
  Macs Restart always opens the dialog (via the Mac tab from the menu), even where the sudoers line skips the
  password. The ask carries the menu's check (`ActionAsk`) so the dialog needn't wait for Mac Info.
- SSH can unlock FileVault after a restart only on Apple silicon with macOS 26 or later (Apple Platform Security
  guide), with Remote Login on. `sshUnlock` in MacInfo and PowerCheck comes from `hw.optional.arm64` (1 on Apple
  silicon, missing on Intel) and `sw_vers -productVersion`, and is null when unknown. `restartText`
  (`src/frontend/actions.ts`) picks Restart's text. With FileVault on and `canUnlock`: the Restart and Unlock line,
  or, when `sshUnlock === false`, a warning (`unlockOnlyLine`) that plain Restart then needs someone at the Mac.
  Without `canUnlock`: a warning (`lockedLine`) when `sshUnlock === false`, else "unlock from a terminal". Warnings
  are `text-warning` with TriangleAlert. The yes or no confirm joins the same lines.
- Restart and Unlock: `fdesetup authrestart -delayminutes -1 -inputplist` arms the unlock for the next restart (per
  `man fdesetup`), then the usual detached `shutdown -r now`. stdin is the password line, then the plist (Username,
  Password, XML-escaped). sudo gets the password line and nothing else: after a wrong password sudo reads the next
  line of its input as another try, so a plist behind the password made one typo cost three attempts against a
  lockout policy (seen with real sudo; checking first with `sudo -v` didn't help, because `verifypw` can let `-v`
  skip the password). The plist goes to the root shell through a named pipe in a private `mktemp -d` folder (the
  root shell's `$1`), so it stays in memory. The folder is always removed and the writer stopped. A background job's
  stdin is /dev/null unless handed another fd, hence `exec 3<&0`. Always needs the password, even with the sudoers
  line: fdesetup needs the user's own password. Tested with stand-ins in `password-command.test.ts`. Never run the
  real command in tests.
- Disk health: the "SMART Status" line of `diskutil info` for the volume the free disk line measures (no root,
  nothing to install). "Verified" is fine, "Not Supported" (USB and virtual disks) hides the row, and any other word
  shows a warning. The Startup disk section is the NVMe SMART log from `diskutil info -plist`, key
  `SMARTDeviceSpecificKeysMayVaryNotGuaranteed` (Apple's name: treat every key as optional). `plutil -extract … json`
  turns that dict into one JSON line (`smart_log`), and `diskSmartOf` reads only the keys it knows: 128-bit counters
  come as `_0` (low) and `_1` (high), data units are 512 000 bytes, TEMPERATURE is kelvin with 0 for none. Power-on
  hours are left out: Apple's SSDs report far too few. No log (older macOS, other disks) hides the section.
- Toasts: only `useToast()` from the SDK. A frame has no Toaster, so `toast` from `sonner` never shows (Termix
  issue #1971). It has no loading toast, so a long action says so with `info` first.
- The host button's menu rows can't have their own icons: in Termix 26.11.3 an item is only `{ id, label, run }` and
  every layout draws each row with the action's icon.
- Termix 26.11.3 bug worth knowing when testing uninstall: on a server's first boot the launcher creates
  `plugin-data` as root with mode 711, so core can't remove the plugin's folder and the plugin's Settings page stays
  after an uninstall. Fixing the folder's owner and uninstalling again cures it. Not the plugin's fault.
