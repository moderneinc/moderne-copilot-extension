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

Each run files its work under a changeset in Moderne, for you to review. Nothing is committed. These prompts worked well. The times are from organizations of 14 to 38 repositories.

**Change code**

- *Upgrade these repositories to Java 21. When the upgrade has run, tell me which repositories changed and what kinds of changes were made, and which repositories did not change and why.* (2 minutes)
- *Find the Spring Boot applications in these repositories and upgrade them to the latest Spring Boot release. Tell me which repositories you upgraded and from which version, and anything the upgrade left for a person to finish.* (11 minutes)

**Fix vulnerabilities**

- *Which repositories are exposed to CVE-2023-50164, and through which dependency? Upgrade each one to the nearest version that fixes it. You're done when every exposed repository has a fix in Moderne.* (2 minutes)
- *Find the dependencies in these repositories with known vulnerabilities, and upgrade each one to the nearest version that fixes them without crossing a major version. Name the CVEs each upgrade fixes. You're done when the fixes are in Moderne and you've listed what needs a major upgrade or has no fix.* (7 minutes)

**Search and understand**

- *Which versions of Jackson (com.fasterxml.jackson.core:jackson-databind) do the repositories use? Give one line per repository with its version, and mark the ones behind the newest version in use.* (35 seconds)
- *Which environment variables do the repositories read? Group them by repository, name up to five variables each with the file that reads it, and leave out tests and vendored code.* (1 minute)

## More

[DEVELOPMENT.md](DEVELOPMENT.md) covers how the plugin works and how to test it.

## License

The [Moderne Source Available License](LICENSE.md).
