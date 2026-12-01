# A machine for long-lived mod copilot chat sessions against one Moderne.
# Build:  docker build -t moderne-sessions .
# Start:  docker run -d --name moderne-<who> -e MOD_TENANT_AUTHORIZATION -e COPILOT_GITHUB_TOKEN -e GH_TOKEN \
#           -e GOAL="Upgrade every repository to Java 25" moderne-sessions
# Attach: docker exec -it moderne-<who> tmux attach -t moderne
FROM ubuntu:24.04

# The user's Moderne. The Moderne CLI installs from it and signs in to it.
ENV MODERNE_URL=https://acme.moderne.io

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git tmux unzip gh \
 && rm -rf /var/lib/apt/lists/*

# Copilot CLI runs on Node 22 or later.
RUN curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && npm install -g @github/copilot \
 && rm -rf /var/lib/apt/lists/*

# Build tools the repositories need go here, such as a JDK, Maven or Gradle. Sessions build and test what
# they change. The Moderne CLI downloads JDKs that are missing, but builds are faster with the usual one here.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openjdk-21-jdk-headless maven \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --shell /bin/bash moderne
USER moderne
WORKDIR /home/moderne

# The Moderne CLI, from the user's Moderne. Its first run downloads the rest of it, so that happens here,
# in the image, rather than at every start. It signs in at start, in entrypoint.sh.
RUN curl -fsSL "$MODERNE_URL/cli" | bash \
 && /home/moderne/.moderne/cli/bin/mod --version
ENV PATH="/home/moderne/.moderne/cli/bin:${PATH}"

COPY --chown=moderne:moderne entrypoint.sh /home/moderne/entrypoint.sh
RUN chmod +x /home/moderne/entrypoint.sh
ENTRYPOINT ["/home/moderne/entrypoint.sh"]
