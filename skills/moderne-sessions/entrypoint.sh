#!/bin/bash
# Signs the Moderne CLI and GitHub in from the environment, then starts one mod copilot chat session in tmux
# and keeps the container running while it does. GOAL is what the session works toward.
set -euo pipefail

: "${MOD_TENANT_AUTHORIZATION:?Set MOD_TENANT_AUTHORIZATION to a Moderne token.}"
: "${COPILOT_GITHUB_TOKEN:?Set COPILOT_GITHUB_TOKEN to a GitHub token with the Copilot Requests permission.}"
: "${GH_TOKEN:?Set GH_TOKEN to a GitHub token that can push branches and open pull requests.}"
: "${GOAL:?Set GOAL to what the session works toward.}"

# Signed in once, the Moderne CLI keeps its token, so the variable can go.
mod config moderne edit "$MODERNE_URL" >/dev/null
printf '%s\n' "$MOD_TENANT_AUTHORIZATION" | mod config moderne login -y --with-token >/dev/null
unset MOD_TENANT_AUTHORIZATION

# git pushes the session's branches with the GitHub CLI's credentials.
gh auth setup-git

mkdir -p "$HOME/work"
cd "$HOME/work"
printf '%s\n' "$GOAL" > goal.md
tmux new-session -d -s moderne "mod copilot chat $HOME/work --prompt @goal.md"

# The container lives as long as the session does.
while tmux has-session -t moderne 2>/dev/null; do
    sleep 30
done
