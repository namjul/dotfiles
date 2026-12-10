# Homelab offline recovery

## Traps

- Use wired Ethernet (`eth0`) for network recovery; Pi USB-C is power-only and never exposes storage.
- Local console login uses `root`'s password (set once with `passwd root`); SSH password login stays disabled.

## Keyboard and monitor

Plug a keyboard and monitor directly into the Pi and log in as `root` with the local console password.

## No password or SSH key (mount the boot disk on another Linux machine)

Power off the Pi, move the boot medium (SD card, USB drive, or NVMe in an enclosure) to another Linux machine, find the `ext4` rootfs partition (`lsblk -f`), then plant the SSH key and/or reset `root`'s password:

```bash
sudo mount /dev/sdX2 /mnt
sudo install -d -m 700 /mnt/root/.ssh
sudo install -m 600 ~/.ssh/id_ed25519_personal-server.pub /mnt/root/.ssh/authorized_keys
sudo passwd --root /mnt root
sudo umount /mnt
```
