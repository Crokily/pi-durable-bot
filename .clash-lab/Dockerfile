FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      systemd systemd-sysv libpam-systemd dbus-user-session curl ca-certificates git xz-utils zstd locales \
    && locale-gen zh_CN.UTF-8 \
    && useradd -u 1001 -m -s /bin/bash pilot \
    && rm -rf /var/lib/apt/lists/*
ENV container=docker
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
