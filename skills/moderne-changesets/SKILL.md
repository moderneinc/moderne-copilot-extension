---
name: moderne-changesets
description: Answer questions about a Moderne changeset and what the agent behind it did. Covers the recipe runs and searches under it, what each changed or found, in which repositories and files, what came of it, and how many tool calls the agent made and how many went to Moderne. Use when the user asks what has been done so far, about a changeset or a mod copilot chat session's work, about a run or search in the moderne-changeset canvas, or about "this" change they have open there.
---

# What a changeset holds

A `mod copilot chat` session works toward one goal in a changeset of its own. Every recipe run and code search the agent makes is a changeset under that one. So the changesets under it are the record of what the agent did. The `moderne-changeset` canvas lists them newest first, one row for each recipe or search, with reruns folded into the row.

## What the user has open

The canvas `moderne_start_session` opens is `moderne-changeset-<changeset id>`. When you open it yourself, use that instanceId too. When the user asks about "this" change or what they are looking at, call `invoke_canvas_action` with that instanceId and the action `selection`. It answers:

- the run or search open under its row, with a link to it in Moderne
- the kind of change picked
- the repository picked, with the diffs of its files

## The runs and searches

`mod graphql -f id=<changeset id> '<query>'` reads Moderne as the user. This lists the changesets under one, oldest first, with what each found:

    query($id: ID!) {
      organization(id: "ε") {
        children: changesets(first: 100, where: {parent: {id: {_eq: $id}}}, orderBy: [{field: CREATED_AT, direction: ASC}]) {
          count
          edges { organization { id } node { __typename id name createdAt
            ... on OrganizationRecipeRunFinished { recipe { id } options { name value } totals { repositoriesWithResults filesChanged } }
            ... on OrganizationRecipeRunError { errorMessage }
            ... on OrganizationSearch { query finishedAt error }
          } }
        }
      }
    }

The goal's own changeset holds the prompt the agent was given, in `review { agents { tool prompt startedAt finishedAt } }`.

## How the agent used Moderne

`toolCalls` counts the tool calls agents made on a changeset and on every changeset under it: how many reached Moderne, through its MCP server or `mod`, and what each did there. A call about a recipe run, such as starting it, waiting on it or reading its data tables, counts on that run. So the goal's changeset has the session's whole count, and each run its share:

    query($id: ID!) {
      organization(id: "ε") {
        changesets(first: 1, where: {id: {_eq: $id}}) { edges { node { toolCalls { total moderne byFunction { function count } } } } }
        children: changesets(first: 100, where: {parent: {id: {_eq: $id}}}) { edges { node { id name toolCalls { total moderne } } } }
      }
    }

A session run with an older Moderne CLI counts its tool calls in `total` and none in `moderne`.

## What a run changed or found: mod study

Read a run's results with `mod study`, not by exploring GraphQL. Every recipe run writes data tables. `SourcesFileResults` lists each file the run changed or marked, and which recipe did it. A "Find …" or "Audit …" recipe changes nothing: what it found is in tables of its own.

List the tables a run wrote:

    mod graphql -f id=<run id> 'query($id: ID!) { organization(id: "ε") { changesets(first: 1, where: {id: {_eq: $id}}) {
      edges { node { dataTables(first: 50) { edges { node { instanceName dataTable { name displayName } } } } } } } } }'

Then query one with DuckDB SQL. The table is `data_table`, and the end of its name after the last dot is enough:

    mod study moderne://changeset/<run id> --data-table SourcesFileResults --sql "DESCRIBE data_table"
    mod study moderne://changeset/<run id> --data-table SourcesFileResults \
      --sql "SELECT repositoryPath, count(*) AS files FROM data_table GROUP BY ALL ORDER BY files DESC"

It prints CSV, up to 10,000 rows with `-m`. `-o <file>.csv` or `.xlsx` writes it to a file instead. Aggregate in SQL rather than reading every row. Every row names its repository and the organizations it belongs to.

`mod study moderne://changeset/<run id> --repositories` lists every repository the run covered and how it went there: its state, the files with results, the files changed, errors, sync status, and when it started and finished.

`mod study moderne://changeset/<run id> --patches` writes each repository's whole patch to `.moderne/run/<run id>/<origin>/<path>/<branch>/fix.patch`, with a `repos.csv` beside them. Read the diffs there, all repositories at once. Run it in a folder of the session's own.

## One repository's diffs with GraphQL

To read one repository's files without writing patches, add `-f origin=… -f path=… -f branch=…`:

    query($id: ID!, $origin: String!, $path: String!, $branch: String!) {
      organization(id: "ε") {
        changesets(first: 1, where: {id: {_eq: $id}}) { edges { node {
          repositories(first: 1, where: {origin: {_eq: $origin}, path: {_eq: $path}, branch: {_eq: $branch}}) {
            edges { node { results(first: 100) { count edges { node { path diff { diff } } } } } }
          }
        } } }
      }
    }

Ask for one repository per query. Moderne answers the files of only the first repository a query reaches. Every other repository in the same query answers `count: 0` and no files, with no error. So never conclude from such a query that a repository has no changes.

A search's diff changes nothing. Ask for `diff { fencedMarkerDiff }` instead, which wraps each match in `{{<marker id>}}`. A match that runs from the first line to the last is the whole file, as `select:file` finds it.

## With the Moderne MCP tools

When the Moderne MCP server is set up, as `moderne_unbox` does, the same results are there too. `processDataTableSql` queries a run's table by `recipeRunId`, and `fetchRecipeRunPatch` gives one repository's patch. `searchChangelog` lists commits and pull requests: give it the session's time span in `since` and `until`, and a `repository`, to see what landed.

## Answering

The user supervises the work and steers it. Answer about the work: what changed and where, what was found, what failed, and what is left. Leave out how you found it, such as the sessions on the changeset, their addresses, the commands you ran and what was refused. Say that only when the user asks how, or when it changes the answer, as when Moderne could not be read.

To learn what has been done, read the changeset. Don't ask the goal session: a session that has ended can't answer, and one that is running is busy with the work. Message it only to steer it, when the user wants to change what it does.

- Tell it in the order the agent worked: what it searched for, what it changed, what it checked and found nothing, and what it ran again. The newest run of a recipe is its last word, since the agent often runs a recipe again after fixing it.
- Group the same change across repositories, as the canvas does. Write "rack 3.2.x → 3.2.9 in 8 repositories", not 8 diffs.
- Read the diffs before saying a change is right. When one looks wrong, quote the line and say why.
- Link to Moderne: `<tenant>/results/<organization id, URL-encoded>/<changeset id>`, with `?repo=<path>` for one repository. `mod config moderne show` names the tenant.
