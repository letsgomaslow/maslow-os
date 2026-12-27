# Installing Omarchy

Maslow OS is installed using an ISO. You can choose between a full-disk install, which takes over the entire drive, or a free-space install, which puts Maslow OS in the unallocated space on a drive — that's how you dual boot alongside Windows or another OS (see [dual-boot install](04-dual-boot-install.md) — note that you'll need to turn off BitLocker in Windows first). Either way, the installation defaults to full encryption, and the full-disk option will wipe the selected drive, so be sure to take a backup before using an existing one!

Maslow OS is in internal preview, so there is no public download yet; see the [README](../README.md#trying-the-preview) for how preview images are built and tested. Once you have an image, verify its checksum, put it on a USB stick (use [balenaEtcher](https://etcher.balena.io/) on Mac/Windows or [caligula](https://github.com/ifd3f/caligula) on Linux), and boot off the stick. Public releases will appear on the [releases page](https://github.com/letsgomaslow/maslow-os/releases).

_Turn off Secure Boot and/or TPM in the BIOS/UEFI settings before installing the current Maslow OS preview._

![The installer's review table of your answers, with Yes and "No, change it" below](images/install-config.webp)

6. Select a drive for your installation, and sit back and watch the installation show go.

![The installer reporting that Omarchy was installed in 2.51 seconds, with a Reboot Now button](images/install-done.webp)

Now you're ready for Maslow OS.

Not ready to install? Press `Space` on the installer's welcome screen to try the full Omarchy desktop without touching your disks. Your machine's hardware and drivers are set up for the session, so you can test Wi-Fi, sound, themes, and apps for real.

### Which ISO

There are three ISOs, so pick the one for your machine:

- **x86** for PCs with an Intel or AMD processor.
- **ARM** for the NVIDIA DGX Spark, RTX Spark laptops from ASUS and Dell, and the Raspberry Pi 4.
- **Snapdragon** for laptops with a Qualcomm Snapdragon processor.

In mainland China, download the China edition's ISOs from [omarchy.cn](https://omarchy.cn/) instead.

### Full disk or dual boot

The installer offers two kinds of install:

- A **full-disk install** takes over the entire drive and wipes it.
- A **free-space install** puts Omarchy in the unallocated space on a drive. That's how you dual boot alongside Windows or another OS. You'll need to turn off BitLocker in Windows first. See [dual-boot install](04-dual-boot-install.md).

### Use a wired or 2.4ghz keyboard!

The full-disk encryption won't allow you to enter the password from a Bluetooth keyboard at startup. Just like you can't use a Bluetooth keyboard to enter the BIOS on a PC. You'll need a keyboard that either uses a 2.4ghz dongle or a cable.

### Installing for another owner

If you're setting up a machine for someone else — a family member, a new employee, a buyer — you shouldn't be answering the personal questions on their behalf. Hit `Ctrl + C` on the very first screen of the installer (the keyboard selection), and Maslow OS will offer to prepare the machine for another owner instead. The system installs right away, but all the personal setup — keyboard layout, username, password — is deferred until the machine boots for the first time. The drive is still encrypted by default, and the password the new owner picks on that first boot becomes the encryption password too. (A machine you've already been using can be handed over without a reinstall too — see [resetting the computer](49-security.md).)

### Unattended installs

The ISO can also install completely on its own — no keyboard, no wizard — when it's handed its configuration on a second drive. That's the way to treat Maslow OS as a base image for VMs and fleet machines. See [unattended installs](06-unattended-installs.md).

To keep the language but write dates, times, numbers, money, units and paper sizes the way another region does (English with European dates and a 24-hour clock, say), pick a region under _Setup > Region > Formats_, where each choice shows a sample, or run `omarchy region formats <code>` (`omarchy region formats list` shows the codes). _Same as language_ goes back to the language's own formats. Like a language switch, it reaches the apps you open afterwards.

Maslow OS is installed with encryption by default. It's the safe, responsible choice for any computer that can possibly be lost or stolen. You don't want anyone with access to your hardware to be able to get your data!

But in special circumstances, like remote Maslow OS installs on protected computers or for throw-away installations without sensitive data, you may want to install without encryption. You can hit `Ctrl + C` on the disk formatting confirmation to switch to an encryption-less installation.

### Help if you're stuck

For product issues, use [Maslow OS Support](https://github.com/letsgomaslow/maslow-os/issues). For upstream engine questions, use [Omarchy Community — engine support](https://omarchy.org/discord).
