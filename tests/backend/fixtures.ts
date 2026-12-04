/** What the info script prints on a Mac where only Sleep is set up (the real format). */
export const MAC_INFO_OUTPUT = `os=Darwin
user=alice
name=Alice's Mac Studio
version=27.2
build=27C55
model=Mac17,4
chip=Apple M5 Max
memory=137438953472
boottime={ sec = 1763400000, usec = 16326 } Mon Nov 17 12:54:08 2026
now=1763659200
disk=3907805184 2930853888
smart=Verified
smart_log={"AVAILABLE_SPARE_THRESHOLD":99,"AVAILABLE_SPARE":100,"MEDIA_ERRORS_1":0,"TEMPERATURE":303,"PERCENTAGE_USED":2,"MEDIA_ERRORS_0":0,"DATA_UNITS_WRITTEN_0":4071510,"DATA_UNITS_WRITTEN_1":0,"POWER_ON_HOURS_0":21}
pm_sleep=0
pm_displaysleep=10
pm_womp=1
pm_ttyskeepawake=1
pm_tcpkeepalive=1
filevault=FileVault is On.
authrestart=true
arm64=1
macos=27.2.1
sudo_nopasswd=sleep
`;

/** What SUDO_RULES_SCRIPT prints on a Mac with FileVault on and only Sleep passwordless. */
export const STUDIO_CHECK = `user=alice
filevault=FileVault is On.
authrestart=true
arm64=1
macos=27.2.1
sudo_nopasswd=sleep
`;

/** What SUDO_RULES_SCRIPT prints once the plugin's sudoers line is in place. */
export const ALL_SET_UP = `sudo_nopasswd=sleep
sudo_nopasswd=restart
sudo_nopasswd=shutdown
`;
