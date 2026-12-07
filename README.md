# Moderne for GitHub Copilot

Lets GitHub Copilot search and change code across all of your repositories at once with [Moderne](https://docs.moderne.io). It works in the GitHub Copilot app and in Copilot CLI.

## Install

In the GitHub Copilot app:

1. Open Customize. Choose Add, then Manage marketplaces.
2. Enter `moderneinc/moderne-copilot-extension` and choose Add.
3. Search Customize for `moderne`, and install the `moderne` plugin.

With Copilot CLI:

```sh
copilot plugin marketplace add moderneinc/moderne-copilot-extension
copilot plugin install moderne@moderne-copilot-extension
copilot --experimental
```

Then ask Copilot to **set up Moderne**. Pick a Moderne the Moderne CLI already knows, or give your Moderne URL or a Code Genome Project token. Copilot signs the CLI in. If your Moderne keeps LSTs from your machine, it also builds a GitHub organization there.

## Try it

`mod copilot chat` works toward one goal across every repository in a Moderne organization:

```sh
mod copilot chat ~/moderne/work --org "<your organization>" --prompt "<prompt>"
```

Each run files its work under a changeset in Moderne, for you to review. Nothing is committed. These prompts worked well. The times are from organizations of 14 to 25 repositories.

**Change code**

- *Upgrade all of these repositories to Java 25.* (100 seconds)
- *Upgrade these repositories to the latest Spring Boot.* (11 minutes)

**Fix vulnerabilities**

- *Find the repositories exposed to CVE-2023-50164 and fix them.* (3½ minutes)
- *Fix the vulnerable dependencies in these repositories without crossing a major version, and tell me what still needs a major upgrade.* (3½ minutes)

**Search and understand**

- *Which versions of jackson-databind do these repositories use?* (30 seconds)
- *Which environment variables do these repositories read?* (90 seconds)

## More

[DEVELOPMENT.md](DEVELOPMENT.md) covers how the plugin works and how to test it.

## License

The [Moderne Source Available License](LICENSE.md).
