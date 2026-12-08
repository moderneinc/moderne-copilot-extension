# Moderne for GitHub Copilot

Lets GitHub Copilot search and change code across all of your repositories at once with [Moderne](https://docs.moderne.io). It works in the GitHub Copilot app and in Copilot CLI.

## Install

Install the plugin in whichever you use: the GitHub Copilot app or Copilot CLI.

<details>
<summary><b>GitHub Copilot app</b></summary>

1. Open Customize. Choose Add, then Manage marketplaces.
2. Enter `moderneinc/moderne-copilot-extension` and choose Add.
3. Search Customize for `moderne`, and install the `moderne` plugin.

</details>

<details>
<summary><b>Copilot CLI</b></summary>

```sh
copilot plugin marketplace add moderneinc/moderne-copilot-extension
copilot plugin install moderne@moderne-copilot-extension
copilot --experimental
```

Extensions are still a preview feature in Copilot CLI, and `--experimental` turns preview features on. Without it, Copilot loads the plugin's skills but never starts its extension, which does the setup below and opens changesets in a canvas. Copilot remembers the setting, so after the first time plain `copilot` is enough.

</details>

Then ask Copilot to **set up Moderne**. Pick a Moderne the Moderne CLI already knows, or give your Moderne URL or a Code Genome Project token. Copilot signs the CLI in. If your Moderne keeps LSTs from your machine, it also builds a GitHub organization there.

## Try it

When Copilot asks which Moderne to set up, enter `app.moderne.io`. Then ask Copilot about the code in one of its organizations, such as Financial Services, or ask it to change that code.

**Ask a question.** Copilot answers in the conversation, with Moderne's search and recipes across every repository.

- *Which versions of jackson-databind do the Financial Services repositories use?*
- *Which Financial Services repositories still use JUnit 4?*

**Change code.** Copilot starts an agent that works on the change across every repository, in a terminal of its own. It files its work under a changeset in Moderne, for you to review. Nothing is committed.

- *Upgrade all of the Financial Services repositories to Java 25.*
- *Find the Financial Services repositories exposed to Java4Shell and fix them.*
- *Fix the vulnerable dependencies in Financial Services without crossing a major version, and tell me what still needs a major upgrade.*

**Follow it.** Ask how the work is going, such as *What has the Java 25 upgrade changed so far?* Copilot reads the agent's changeset and tells you. You can also redirect the agent while it works.

Without the Copilot app, `mod copilot chat` starts the same agent from a terminal:

```sh
mod copilot chat ~/moderne/work --org "Financial Services" --prompt "Upgrade all of these repositories to Java 25."
```

## More

[DEVELOPMENT.md](DEVELOPMENT.md) covers how the plugin works and how to test it.

## License

The [Moderne Source Available License](LICENSE.md).
