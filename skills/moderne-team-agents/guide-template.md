# Starting a mod copilot chat agent

Our Moderne is at {{MODERNE_URL}}. A `mod copilot chat` agent is Copilot driving Moderne toward one objective, across every repository Moderne has. Agents run on {{PLATFORM}}, so they keep going after you close your laptop.

## Once: your tokens

You need three tokens. Put them in {{SECRET_STORE}} as described below.

1. **Moderne token.** Sign in to {{MODERNE_URL}}, open your profile, and make an access token. Save it as `MOD_TENANT_AUTHORIZATION`.
2. **Copilot token.** Make a GitHub fine-grained personal access token with the Copilot Requests permission. Save it as `COPILOT_GITHUB_TOKEN`.
3. **GitHub token.** Make a GitHub token that can push branches and open pull requests in {{GITHUB_ORG}}. Save it as `GH_TOKEN`.

{{HOW_TO_STORE_SECRETS}}

## Start an agent

Pick an objective in a sentence, such as "Upgrade every repository to Java 25, with a pull request for each repository." Then run:

```sh
{{START_COMMAND}}
```

## Follow it

- In Moderne: {{MODERNE_URL}} shows every agent and what it has changed.
- In its terminal: {{ATTACH_COMMAND}}, then `Ctrl-b d` to leave it running.

Inside the agent's chat, `/every 12h <what to do>` repeats a pass every 12 hours.

## Stop it

```sh
{{STOP_COMMAND}}
```
