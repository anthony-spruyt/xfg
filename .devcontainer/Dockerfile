# Coder workspaces set BASE_REGISTRY to Nexus.
ARG BASE_REGISTRY=docker.io
# renovate: datasource=docker depName=docker.io/aspruyt/devcontainer-common versioning=semver
FROM $BASE_REGISTRY/aspruyt/devcontainer-common:2.5.11@sha256:072642981b8047f7cafb2a786e547944048ba9d6b0c32d3d096819a6db00df49

# SSH to GitHub can stall on port 22. HostKeyAlias keeps the key check on the github.com known_hosts entry.
RUN printf '%s\n' \
    'Host github.com' \
    '    HostName ssh.github.com' \
    '    Port 443' \
    '    HostKeyAlias github.com' \
    '    ConnectTimeout 10' \
    > /etc/ssh/ssh_config.d/github.conf

# In the image, not ~/.claude, which is shared with the host.
# Coder mounts its own file at the target, read-only, during the build, so never write over one.
COPY claude-managed-settings.json /usr/local/share/claude-managed-settings.json
RUN [ -e /etc/claude-code/managed-settings.json ] || \
    install -Dm644 /usr/local/share/claude-managed-settings.json /etc/claude-code/managed-settings.json

# Coder workspaces inject NEXUS_URL via envbuilder_env; local devcontainers get no apt caching unless the user exports it.
ARG NEXUS_URL=""
RUN set -eu; \
    if [ -z "${NEXUS_URL}" ]; then \
        echo "NEXUS_URL unset — leaving apt sources unchanged"; \
    else \
        echo "Routing Ubuntu archive through ${NEXUS_URL}/repository/apt-ubuntu-proxy/"; \
        . /etc/os-release; \
        c="${VERSION_CODENAME}"; \
        { \
            echo "Types: deb"; \
            echo "URIs: ${NEXUS_URL}/repository/apt-ubuntu-proxy/"; \
            echo "Suites: ${c} ${c}-updates ${c}-security ${c}-backports"; \
            echo "Components: main restricted universe multiverse"; \
            echo "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg"; \
        } > /etc/apt/sources.list.d/ubuntu.sources; \
        : > /etc/apt/sources.list; \
    fi

HEALTHCHECK NONE

USER 1001
