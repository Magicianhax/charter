# The tools for home disks, which the Rattle host runs in containers of their own (rattle/host/src/disks.rt): mkfs.ext4 makes the
# file system, and losetup attaches the file. The host cannot start programs, only containers. No renter's code runs in it, and it
# never has a network. deploy: docker build -t charter-disk jobs/disk
ARG BASE=debian:trixie-slim
FROM ${BASE}
# losetup is in Debian's package `mount`, which comes with util-linux's version.
RUN apt-get update \
  && apt-get install -y --no-install-recommends e2fsprogs util-linux mount \
  && rm -rf /var/lib/apt/lists/* \
  && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
  && mke2fs -V && losetup --version
USER 65534:65534
CMD ["/bin/false"]
