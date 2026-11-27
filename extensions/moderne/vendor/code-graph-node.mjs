import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
// src/records.ts
/**
* What a host pushes to the library. The records follow the rows of the code graph
* database (see CODE_GRAPH_FORMAT.md in moderne-cli) and the rows of the run's trace.csv.
*/
/** What a node is, in the order of the codes the library uses. */
var NODE_KINDS = [
	"repository",
	"package",
	"file",
	"class",
	"method",
	"field",
	"type",
	"type_method",
	"type_field"
];
/**
* The languages of the files a build writes, in the order of their codes. The first eight
* are the languages whose `J` trees hold classes, methods and fields. `other` is a file the
* build kept without parsing it.
*/
var LANGUAGES = [
	"java",
	"kotlin",
	"groovy",
	"javascript",
	"typescript",
	"python",
	"csharp",
	"go",
	"yaml",
	"xml",
	"json",
	"properties",
	"toml",
	"hcl",
	"protobuf",
	"sql",
	"cobol",
	"docker",
	"ruby",
	"text",
	"other"
];
var LANGUAGE_SET = new Set(LANGUAGES);
/**
* A file's language as the library knows it. The CLI names a tree's language after the
* package of its tree, so a language this list doesn't have reads as `other`.
*/
function asLanguage(name) {
	if (name === null || name === void 0 || name === "") return null;
	return LANGUAGE_SET.has(name) ? name : "other";
}
/** How a type_edge row's walk got from its parent to its child, in the order of the codes the wire uses. */
var TYPE_EDGE_KINDS = [
	"member",
	"signature",
	"supertype",
	"argument"
];
/** What a step is, in the order of the codes the wire uses. */
var STEP_KINDS = [
	"build",
	"phase",
	"module",
	"task"
];
/** How a step ended, in the order of the codes the wire uses. */
var STEP_OUTCOMES = [
	"succeeded",
	"failed",
	"skipped"
];
/** What sort of class a class node is, in the order of their codes. */
var CLASS_KINDS = [
	"class",
	"interface",
	"enum",
	"record",
	"annotation",
	"object",
	"other"
];
/** Whether a batch holds nothing at all. */
function isEmptyBatch(batch) {
	return !batch.reset && batch.run === void 0 && !batch.nodes?.length && !batch.repositories?.length && !batch.starts?.length && !batch.steps?.length && !batch.stepUpdates?.length && !batch.contains?.length && !batch.supertypes?.length && !batch.binds?.length && !batch.gatheredBinds?.length && !batch.firstBinds?.length && !batch.typeEdges?.length && !batch.outcomes?.length && !batch.sizeHints?.length && !batch.packageLevel?.length && !batch.wholeTrees?.length && batch.ended === void 0;
}
/**
* The key that joins a repository row to its row in trace.csv: origin, path and partition.
* The branch is compared on its own, and only when the repository row has one, since
* `publish --sync-csv` leaves it out of a row whose repos.csv line gave none.
*/
function repositoryKey(origin, path, partitionName) {
	return `${origin}\u0001${path}\u0001${partitionName ?? ""}`;
}
/** Whether a trace.csv row's branch fits a repository row's. A row with no branch fits any. */
function branchMatches(repositoryBranch, traceBranch) {
	return repositoryBranch === null || repositoryBranch === traceBranch;
}
// src/trace.ts
var QUOTE = 34;
var LF = 10;
var CR = 13;
/**
* Splits bytes of a CSV file into complete rows. The bytes must start at a row boundary.
* A line feed inside quotes belongs to its field. Quotes, commas and line feeds are ASCII,
* so they never occur inside a multi-byte UTF-8 character and the scan can work on bytes.
*
* Returns the [start, end) range of each complete row, without its line ending, and how
* many bytes those rows used. Bytes after the last line feed are a row still being written.
*/
function scanCsvRows(bytes, start = 0, end = bytes.length) {
	const rows = [];
	let inQuotes = false;
	let rowStart = start;
	for (let i = start; i < end; i++) {
		const b = bytes[i];
		if (b === QUOTE) inQuotes = !inQuotes;
		else if (b === LF && !inQuotes) {
			const rowEnd = i > rowStart && bytes[i - 1] === CR ? i - 1 : i;
			rows.push([rowStart, rowEnd]);
			rowStart = i + 1;
		}
	}
	return {
		rows,
		consumed: rowStart - start
	};
}
/** Splits one CSV row into its fields. A quoted field may hold commas, quotes and line breaks. */
function parseCsvRow(row) {
	const fields = [];
	const n = row.length;
	let i = 0;
	let done = false;
	while (!done) {
		let field = "";
		if (row.charCodeAt(i) === QUOTE) {
			i++;
			while (i < n) {
				const quote = row.indexOf("\"", i);
				if (quote < 0) {
					field += row.slice(i);
					i = n;
					break;
				}
				field += row.slice(i, quote);
				if (row.charCodeAt(quote + 1) === QUOTE) {
					field += "\"";
					i = quote + 2;
				} else {
					i = quote + 1;
					break;
				}
			}
			const comma = row.indexOf(",", i);
			const tailEnd = comma < 0 ? n : comma;
			field += row.slice(i, tailEnd);
			i = tailEnd;
		} else {
			const comma = row.indexOf(",", i);
			const fieldEnd = comma < 0 ? n : comma;
			field = row.slice(i, fieldEnd);
			i = fieldEnd;
		}
		fields.push(field);
		if (i >= n) done = true;
		else {
			i++;
			if (i === n) {
				fields.push("");
				done = true;
			}
		}
	}
	return fields;
}
/** Finds the columns in trace.csv's header row. A missing column is -1. */
function traceColumns(header) {
	const at = (name) => header.indexOf(name);
	return {
		origin: (header.length > 0 ? header[0].replace(/^﻿/, "") : "") === "origin" ? 0 : at("origin"),
		path: at("path"),
		branch: at("branch"),
		buildOutcome: at("buildOutcome"),
		buildFailureReason: at("buildFailureReason"),
		buildStartTime: at("buildStartTime"),
		buildEndTime: at("buildEndTime"),
		buildSourceFileCount: at("buildSourceFileCount"),
		buildLineCount: at("buildLineCount")
	};
}
function text(fields, column) {
	if (column < 0 || column >= fields.length) return null;
	const value = fields[column];
	return value === "" ? null : value;
}
function count(fields, column) {
	const value = text(fields, column);
	if (value === null) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}
function instant(fields, column) {
	const value = text(fields, column);
	if (value === null) return null;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? null : ms;
}
/**
* Reads a trace.csv row as a build outcome. Returns null for a row without an origin
* and path. A partition is written as `path!partition`, so the path is split there.
*/
function outcomeFromTraceRow(columns, fields) {
	const origin = text(fields, columns.origin);
	const fullPath = text(fields, columns.path);
	if (origin === null || fullPath === null) return null;
	const bang = fullPath.indexOf("!");
	return {
		origin,
		path: bang < 0 ? fullPath : fullPath.slice(0, bang),
		branch: text(fields, columns.branch),
		partitionName: bang < 0 ? null : fullPath.slice(bang + 1),
		buildOutcome: text(fields, columns.buildOutcome),
		buildFailureReason: text(fields, columns.buildFailureReason),
		buildStartTime: instant(fields, columns.buildStartTime),
		buildEndTime: instant(fields, columns.buildEndTime),
		buildSourceFileCount: count(fields, columns.buildSourceFileCount),
		buildLineCount: count(fields, columns.buildLineCount)
	};
}
/** Writes one CSV field, quoting it when it holds a comma, a quote or a line break. */
function csvField(value) {
	if (value === null || value === void 0) return "";
	const s = String(value);
	return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, "\"\"")}"` : s;
}
// src/node/trace-reader.ts
var CHUNK = 8388608;
/**
* Reads a run's trace.csv as it grows. It keeps the byte offset of the end of the last
* whole row, so a row cut across two reads is read once the rest of it arrives.
*/
var TraceReader = class {
	path;
	/** Bytes read, always at the end of a whole row. */
	offset;
	columns = null;
	decoder = new TextDecoder("utf-8");
	constructor(path, offset = 0) {
		this.path = path;
		this.offset = offset;
	}
	/**
	* Reads the rows added since the last read. `restarted` says the file got shorter, so it
	* was replaced and read again from its start. With `maxBytes`, it stops after about that
	* many bytes of whole rows, and `more` says there is more to read.
	*/
	read(options = {}) {
		const outcomes = [];
		let restarted = false;
		let more = false;
		let fd;
		try {
			fd = openSync(this.path, "r");
		} catch {
			return {
				outcomes,
				restarted,
				more
			};
		}
		try {
			const size = fstatSync(fd).size;
			if (size < this.offset) {
				this.offset = 0;
				this.columns = null;
				restarted = true;
			}
			if (this.columns === null && this.offset > 0) this.readHeader(fd, size);
			const limit = options.maxBytes ?? Number.POSITIVE_INFINITY;
			const from = this.offset;
			let chunk = Math.min(CHUNK, Math.max(65536, limit));
			while (this.offset < size) {
				if (this.offset > from && this.offset - from + chunk > limit) {
					more = true;
					break;
				}
				const length = Math.min(chunk, size - this.offset);
				const bytes = new Uint8Array(length);
				const { rows, consumed } = scanCsvRows(bytes, 0, readSync(fd, bytes, 0, length, this.offset));
				for (const [start, end] of rows) {
					const fields = parseCsvRow(this.decoder.decode(bytes.subarray(start, end)));
					if (this.columns === null) {
						this.columns = traceColumns(fields);
						continue;
					}
					const outcome = outcomeFromTraceRow(this.columns, fields);
					if (outcome) outcomes.push(outcome);
				}
				if (consumed === 0) {
					if (length >= size - this.offset) break;
					chunk *= 2;
				}
				this.offset += consumed;
			}
		} finally {
			closeSync(fd);
		}
		return {
			outcomes,
			restarted,
			more
		};
	}
	readHeader(fd, size) {
		const length = Math.min(size, 1048576);
		const bytes = new Uint8Array(length);
		const { rows } = scanCsvRows(bytes, 0, readSync(fd, bytes, 0, length, 0));
		if (rows.length > 0) {
			const [start, end] = rows[0];
			this.columns = traceColumns(parseCsvRow(this.decoder.decode(bytes.subarray(start, end))));
		}
	}
};
// src/node/reader.ts
/**
* Builds that start together can commit their start out of order, so each poll reads starts
* from a little before the latest one it saw, and skips the ones it has.
*/
var START_WINDOW = 1e4;
/**
* Maven and Gradle stamp the times of their own modules and tasks, and the CLI writes them up
* to a second later. So a resumed reader sends the ends from a few seconds before the latest
* one its viewer had.
*/
var STEP_WINDOW = 5e3;
/**
* How many step ids one read covers when the step table has no index on its repository.
* Each read takes a few milliseconds, and a server does other work between them.
*/
var STEP_SPAN = 1e5;
var NODE_COLUMNS = "n.id AS id, CAST(n.identity AS TEXT) AS identity, n.kind AS kind, n.name AS name, n.language AS language, n.class_kind AS class_kind, n.parameters AS parameters";
var STEP_COLUMNS = "id, repository, parent, kind, name, total, started, ended, outcome";
function nodeRecord(row) {
	return {
		id: row.id,
		identity: row.identity,
		kind: row.kind,
		name: row.name,
		language: asLanguage(row.language),
		classKind: row.class_kind ?? null,
		parameters: row.parameters ?? null
	};
}
var STEP_KIND_SET = new Set(STEP_KINDS);
var STEP_OUTCOME_SET = new Set(STEP_OUTCOMES);
function stepOutcome(value) {
	return typeof value === "string" && STEP_OUTCOME_SET.has(value) ? value : null;
}
function stepRecord(row) {
	const kind = row.kind;
	return {
		id: row.id,
		repository: row.repository,
		parent: row.parent ?? null,
		kind: STEP_KIND_SET.has(kind) ? kind : "phase",
		name: row.name,
		total: row.total ?? null,
		started: row.started,
		ended: row.ended ?? null,
		outcome: stepOutcome(row.outcome)
	};
}
function stepUpdate(row) {
	return {
		id: row.id,
		total: row.total ?? null,
		ended: row.ended ?? null,
		outcome: stepOutcome(row.outcome)
	};
}
function containsRecord(row) {
	return {
		id: row.id,
		parent: row.parent,
		child: row.child,
		repository: row.repository,
		time: row.time
	};
}
function supertypeRecord(row) {
	return {
		id: row.id,
		class: row.class,
		supertype: row.supertype,
		repository: row.repository,
		time: row.time
	};
}
function bindRecord(row) {
	return {
		id: row.id,
		node: row.node,
		type: row.type,
		repository: row.repository,
		time: row.time
	};
}
var TYPE_EDGE_KIND_SET = new Set(TYPE_EDGE_KINDS);
function typeEdgeRecord(row) {
	const kind = row.kind;
	return {
		id: row.id,
		parent: row.parent,
		child: row.child,
		kind: TYPE_EDGE_KIND_SET.has(kind) ? kind : "signature",
		time: row.time
	};
}
/** A type_edge row read as an array: id, parent, child, kind, time. */
function typeEdgeArray(r) {
	const kind = r[3];
	return {
		id: r[0],
		parent: r[1],
		child: r[2],
		kind: TYPE_EDGE_KIND_SET.has(kind) ? kind : "signature",
		time: r[4]
	};
}
/** A node row read as an array, in NODE_COLUMNS order. */
function nodeArray(r) {
	return {
		id: r[0],
		identity: r[1],
		kind: r[2],
		name: r[3],
		language: asLanguage(r[4]),
		classKind: r[5] ?? null,
		parameters: r[6] ?? null
	};
}
/**
* Runs a statement for its rows as arrays, which spares an object with named keys for each
* of hundreds of thousands of rows. A Node without that reads objects and turns them into arrays.
*/
function arrayRows(statement) {
	const s = statement;
	if (typeof s.setReturnArrays === "function") return (...params) => {
		s.setReturnArrays?.(true);
		try {
			return s.all(...params);
		} finally {
			s.setReturnArrays?.(false);
		}
	};
	return (...params) => s.all(...params).map((row) => Object.values(row));
}
/** How many type_edge rows the overview reads at a time. */
var TYPE_PAGE = 2e4;
/** How many binds rows the overview gathers at a time. */
var BIND_PAGE = 5e4;
function repositoryRecord(row) {
	return {
		id: row.id,
		node: row.node,
		origin: row.origin,
		path: row.path,
		branch: row.branch ?? null,
		partitionName: row.partition_name ?? null,
		started: row.started ?? null
	};
}
function runRecord(row) {
	return {
		version: row.version,
		command: row.command,
		id: row.id,
		started: row.started,
		ended: row.ended ?? null
	};
}
/**
* Reads a run directory's code-graph.db and trace.csv from another process while the build
* writes them. It never writes. A finished run opens as immutable, so reading it leaves no
* -wal or -shm file behind.
*/
var CodeGraphReader = class {
	runDirectory;
	databasePath;
	tracePath;
	db = null;
	immutable = false;
	stamp = {
		ino: 0,
		size: 0,
		mtime: 0
	};
	statements = /* @__PURE__ */ new Map();
	run = null;
	position;
	seenStarts = /* @__PURE__ */ new Set();
	trace;
	limit;
	polls = 0;
	endedAtPoll = -1;
	pendingReset = false;
	resumed;
	/** Which tables the open connection's database has. Older ones lack step, binds and type_edge. */
	tables = /* @__PURE__ */ new Map();
	/** Whether the open connection's step table has an index on its repository. */
	stepIndex = null;
	/** The steps sent as open whose ends aren't sent yet, with the total last sent for each. */
	openTotals = /* @__PURE__ */ new Map();
	/** A resumed reader doesn't know which steps its viewer has open, so it sends the recent ends. */
	stepsResumed;
	/** Whether the last poll stopped at its row limit, so there is more to read now. */
	behind = false;
	constructor(runDirectory, options = {}) {
		this.runDirectory = runDirectory;
		this.databasePath = join(runDirectory, "code-graph.db");
		this.tracePath = join(runDirectory, "trace.csv");
		this.limit = options.limit ?? 2e4;
		this.resumed = options.cursor !== void 0;
		this.stepsResumed = this.resumed;
		this.position = options.cursor ? { ...options.cursor } : {
			node: 0,
			contains: 0,
			supertype: 0,
			repository: 0,
			started: 0,
			trace: 0,
			step: 0,
			stepEnded: 0,
			binds: 0,
			typeEdge: 0
		};
		this.trace = new TraceReader(this.tracePath, this.position.trace);
	}
	/** Where the reader is. Pass it to a new reader to carry on from here. */
	get cursor() {
		return {
			...this.position,
			trace: this.trace.offset
		};
	}
	/** The run row, once read. */
	get runRecord() {
		return this.run;
	}
	/** Whether the database exists yet. */
	get hasDatabase() {
		return existsSync(this.databasePath);
	}
	/** Whether the run is over and everything it wrote has been read. */
	get done() {
		return this.run !== null && this.run.ended !== null && this.endedAtPoll >= 0 && this.polls > this.endedAtPoll + 1 && !this.behind;
	}
	/** Reads what is new since the last poll. Returns null when nothing is. */
	poll() {
		this.polls++;
		const batch = {};
		const trace = this.trace.read();
		const db = this.connect();
		if (this.pendingReset) {
			batch.reset = true;
			this.pendingReset = false;
		}
		this.behind = false;
		if (db) {
			db.exec("BEGIN");
			try {
				this.readRun(batch);
				this.readRepositories(batch);
				this.readStarts(batch);
				this.readSteps(batch);
				this.readRows(batch);
			} finally {
				db.exec("COMMIT");
			}
		}
		const runStarted = this.run?.started ?? 0;
		const outcomes = trace.outcomes.filter((o) => this.isCurrent(o, runStarted));
		if (outcomes.length > 0) batch.outcomes = outcomes;
		return isEmptyBatch(batch) ? null : batch;
	}
	/**
	* What a viewer that starts late needs first: the run, every repository and its outcome,
	* and the whole trees of the repositories still building, with their binds. The finished
	* repositories come at package level with nothing below them yet, and their binds gathered
	* onto their own nodes. A viewer asks for the package levels it draws with `packages`, and
	* for whole trees with `detail`. Every type_edge row comes too, with its nodes, since it
	* grows with the types rather than with the repositories. The reader carries on from here.
	*/
	overview() {
		return finish(this.overviewSteps());
	}
	/**
	* The overview, made in steps of a few milliseconds each, with `pause` awaited between
	* them, so a server can do other work while it reads a big run.
	*/
	overviewInSteps(pause) {
		return finishInSteps(this.overviewSteps(), pause);
	}
	*overviewSteps() {
		const batch = {
			reset: true,
			catchUp: true
		};
		this.pendingReset = false;
		this.trace = new TraceReader(this.tracePath, 0);
		let outcomes = [];
		for (;;) {
			const read = this.trace.read({ maxBytes: 524288 });
			if (read.restarted) outcomes = [];
			for (const outcome of read.outcomes) outcomes.push(outcome);
			if (!read.more) break;
			yield;
		}
		const db = this.connect();
		if (!db) {
			if (outcomes.length) batch.outcomes = outcomes;
			return batch;
		}
		db.exec("BEGIN");
		try {
			const runRow = this.statement("SELECT version, command, id, started, ended FROM run LIMIT 1").get();
			if (runRow) {
				this.run = runRecord(runRow);
				batch.run = { ...this.run };
				if (this.run.ended !== null) this.endedAtPoll = this.polls;
			}
			const max = (table) => this.statement(`SELECT max(id) AS m FROM ${table}`).get().m ?? 0;
			const maxNode = max("node");
			const maxContains = max("contains");
			const maxSupertype = max("supertype");
			const hasSteps = this.hasStepTable();
			const maxStep = hasSteps ? max("step") : 0;
			const maxBinds = this.hasTable("binds") ? max("binds") : 0;
			const maxTypeEdge = this.hasTable("type_edge") ? max("type_edge") : 0;
			const nodes = [];
			const sent = /* @__PURE__ */ new Set();
			const addNode = (row) => {
				const id = row.id;
				if (!sent.has(id)) {
					sent.add(id);
					nodes.push(nodeRecord(row));
				}
			};
			const repositories = [];
			for (;;) {
				const after = repositories.length ? repositories[repositories.length - 1].id : 0;
				const rows = this.statement(`SELECT r.id AS rid, r.node AS node, r.origin AS origin, r.path AS path, r.branch AS branch, r.partition_name AS partition_name, r.started AS started, ${NODE_COLUMNS} FROM repository r JOIN node n ON n.id = r.node WHERE r.id > ? ORDER BY r.id LIMIT 2000`).all(after);
				for (const row of rows) {
					repositories.push(repositoryRecord({
						...row,
						id: row.rid
					}));
					addNode(row);
				}
				if (rows.length < 2e3) break;
				yield;
			}
			batch.repositories = repositories;
			const runStarted = this.run?.started ?? 0;
			const current = outcomes.filter((o) => this.isCurrent(o, runStarted));
			const finished = /* @__PURE__ */ new Map();
			let count = 0;
			for (const o of current) {
				if (++count % 1e4 === 0) yield;
				const key = repositoryKey(o.origin, o.path, o.partitionName);
				const branches = finished.get(key);
				if (branches) branches.push(o.branch);
				else finished.set(key, [o.branch]);
			}
			const contains = [];
			const supertypes = [];
			const binds = [];
			const packageLevel = [];
			const wholeTrees = [];
			let started = 0;
			count = 0;
			for (const repo of repositories) {
				if (++count % 1e4 === 0) yield;
				if (repo.started !== null) {
					this.seenStarts.add(repo.id);
					started = Math.max(started, repo.started);
				}
				const done = !!finished.get(repositoryKey(repo.origin, repo.path, repo.partitionName))?.some((branch) => branchMatches(repo.branch, branch));
				if (!done && repo.started === null) continue;
				if (!done) {
					this.wholeTree(repo.id, {
						contains: maxContains,
						supertype: maxSupertype,
						binds: maxBinds
					}, addNode, contains, supertypes, binds);
					wholeTrees.push(repo.id);
					yield;
					continue;
				}
				packageLevel.push(repo.id);
			}
			let stepEnded = 0;
			this.openTotals.clear();
			if (hasSteps) {
				const steps = yield* this.stepsOf(wholeTrees, maxStep);
				if (steps.length) batch.steps = steps;
				for (const step of steps) if (step.ended === null) this.openTotals.set(step.id, step.total);
				stepEnded = this.statement("SELECT max(ended) AS m FROM step").get().m ?? 0;
			}
			const typeEdges = yield* this.typeEdges(maxTypeEdge, sent, nodes);
			const { gathered, first } = maxBinds > 0 && packageLevel.length ? yield* this.gatherBinds(repositories, packageLevel, maxBinds) : {
				gathered: [],
				first: []
			};
			this.addNodes(gathered.map((g) => g.type), sent, nodes);
			if (first.length) batch.firstBinds = first;
			batch.nodes = nodes.sort((a, b) => a.id - b.id);
			if (contains.length) batch.contains = contains;
			if (supertypes.length) batch.supertypes = supertypes;
			if (binds.length) batch.binds = binds;
			if (gathered.length) batch.gatheredBinds = gathered;
			if (typeEdges.length) batch.typeEdges = typeEdges;
			if (packageLevel.length) batch.packageLevel = packageLevel;
			if (wholeTrees.length) batch.wholeTrees = wholeTrees;
			if (current.length) batch.outcomes = current;
			const lastRepository = repositories.length ? repositories[repositories.length - 1].id : 0;
			this.position = {
				node: maxNode,
				contains: maxContains,
				supertype: maxSupertype,
				repository: lastRepository,
				started,
				trace: this.trace.offset,
				step: maxStep,
				stepEnded,
				binds: maxBinds,
				typeEdge: maxTypeEdge
			};
			this.stepsResumed = false;
		} finally {
			db.exec("COMMIT");
		}
		return batch;
	}
	/**
	* The binds rows of repositories that come at package level, gathered onto each repository's
	* own node, a page of rows at a time. A viewer draws their lines from there until it reads a
	* whole tree, and knows from them which types files bind.
	*/
	*gatherBinds(repositories, ids, maxId) {
		const wanted = new Set(ids);
		const roots = /* @__PURE__ */ new Map();
		for (const r of repositories) if (wanted.has(r.id)) roots.set(r.id, r.node);
		const out = [];
		const at = /* @__PURE__ */ new Map();
		const first = /* @__PURE__ */ new Map();
		const read = arrayRows(this.statement("SELECT b.id, b.node, b.type, b.repository, b.time, n.kind = 'class' FROM binds b JOIN node n ON n.id = b.node WHERE b.id > ? AND b.id <= ?"));
		for (let after = 0; after < maxId; after += BIND_PAGE) {
			for (const r of read(after, Math.min(maxId, after + BIND_PAGE))) {
				const id = r[0];
				const type = r[2];
				const repository = r[3];
				const time = r[4];
				const declares = r[5] === 1;
				const key = type * 2 + (declares ? 1 : 0);
				const best = first.get(key);
				if (!best || time < best.time || time === best.time && id < best.id) first.set(key, {
					id,
					node: r[1],
					type,
					repository,
					time,
					declares
				});
				const node = roots.get(repository);
				if (node === void 0) continue;
				const gatherKey = (type * 2 ** 20 + repository) * 2 + (declares ? 1 : 0);
				const k = at.get(gatherKey);
				if (k === void 0) {
					at.set(gatherKey, out.length);
					out.push({
						node,
						type,
						repository,
						time,
						weight: 1,
						declares
					});
				} else {
					out[k].weight++;
					out[k].time = Math.min(out[k].time, time);
				}
			}
			yield;
		}
		return {
			gathered: out,
			first: [...first.values()]
		};
	}
	/** Reads the nodes of some ids that weren't sent yet. */
	addNodes(ids, sent, nodes) {
		const db = this.connect();
		const wanted = [...new Set(ids.filter((id) => !sent.has(id)))];
		if (!db || wanted.length === 0) return;
		for (let k = 0; k < wanted.length; k += 500) {
			const chunk = wanted.slice(k, k + 500);
			const sql = `SELECT ${NODE_COLUMNS} FROM node n WHERE n.id IN (${chunk.map(() => "?").join(",")})`;
			for (const row of db.prepare(sql).all(...chunk)) {
				sent.add(row.id);
				nodes.push(nodeRecord(row));
			}
		}
	}
	/**
	* Every type_edge row up to an id, a page at a time with a yield between pages, and the nodes
	* they name that weren't sent yet.
	*/
	*typeEdges(maxId, sent, nodes) {
		const rows = [];
		if (maxId <= 0) return rows;
		const wanted = /* @__PURE__ */ new Set();
		const edges = arrayRows(this.statement("SELECT id, parent, child, kind, time FROM type_edge WHERE id > ? AND id <= ? ORDER BY id LIMIT ?"));
		for (let after = 0;;) {
			const page = edges(after, maxId, TYPE_PAGE);
			for (const r of page) {
				const row = typeEdgeArray(r);
				rows.push(row);
				if (!sent.has(row.parent)) wanted.add(row.parent);
				if (!sent.has(row.child)) wanted.add(row.child);
			}
			if (page.length < TYPE_PAGE) break;
			after = rows[rows.length - 1].id;
			yield;
		}
		if (wanted.size > 0) {
			const read = arrayRows(this.statement(`SELECT ${NODE_COLUMNS} FROM node n WHERE n.id > ? AND n.kind IN ('type', 'type_method', 'type_field') ORDER BY n.id LIMIT ?`));
			for (let after = 0;;) {
				const page = read(after, TYPE_PAGE);
				for (const r of page) {
					const id = r[0];
					if (wanted.has(id) && !sent.has(id)) {
						sent.add(id);
						nodes.push(nodeArray(r));
					}
				}
				if (page.length < TYPE_PAGE) break;
				after = page[page.length - 1][0];
				yield;
			}
		}
		return rows;
	}
	/**
	* The steps of some repositories, in id order, up to a step id. Without an index on the
	* step table's repository, it reads the whole table a stretch of ids at a time, with a yield
	* between stretches.
	*/
	*stepsOf(repositories, maxStep) {
		const steps = [];
		const span = this.hasStepIndex() ? maxStep : STEP_SPAN;
		let first = true;
		for (let k = 0; k < repositories.length; k += 500) {
			const chunk = repositories.slice(k, k + 500);
			const statement = this.db.prepare(`SELECT ${STEP_COLUMNS} FROM step WHERE repository IN (${chunk.map(() => "?").join(",")}) AND id > ? AND id <= ? ORDER BY id`);
			for (let from = 0; from < maxStep; from += span) {
				if (!first) yield;
				first = false;
				for (const row of statement.all(...chunk, from, Math.min(maxStep, from + span))) steps.push(stepRecord(row));
			}
		}
		if (repositories.length > 500) steps.sort((a, b) => a.id - b.id);
		return steps;
	}
	/** One repository's whole tree as it stands, with the nodes it uses, its supertype rows and its binds. */
	detail(repository) {
		return finish(this.detailSteps(repository));
	}
	/**
	* One repository's whole tree, read in steps of a few milliseconds each with `pause` awaited
	* between them, as the overview is.
	*/
	detailInSteps(repository, pause) {
		return finishInSteps(this.detailSteps(repository), pause);
	}
	*detailSteps(repository) {
		const batch = {
			catchUp: true,
			wholeTrees: [repository]
		};
		const db = this.connect();
		if (!db) return batch;
		db.exec("BEGIN");
		try {
			const nodes = [];
			const sent = /* @__PURE__ */ new Set();
			const addNode = (row) => {
				const id = row.id;
				if (!sent.has(id)) {
					sent.add(id);
					nodes.push(nodeRecord(row));
				}
			};
			const contains = [];
			const supertypes = [];
			const binds = [];
			const all = Number.MAX_SAFE_INTEGER;
			this.wholeTree(repository, {
				contains: all,
				supertype: all,
				binds: all
			}, addNode, contains, supertypes, binds);
			batch.nodes = nodes;
			batch.contains = contains;
			if (supertypes.length) batch.supertypes = supertypes;
			if (binds.length) batch.binds = binds;
			if (this.hasStepTable()) {
				const maxStep = this.statement("SELECT max(id) AS m FROM step").get().m ?? 0;
				yield;
				const steps = yield* this.stepsOf([repository], maxStep);
				if (steps.length) batch.steps = steps;
			}
		} finally {
			db.exec("COMMIT");
		}
		return batch;
	}
	/**
	* Repositories' trees down to package level: the rows from each repository to its
	* packages, and files with no package, with how many children each has and the language of
	* one of its files.
	*/
	packages(repositories) {
		const batch = {
			catchUp: true,
			packageLevel: [...repositories]
		};
		const db = this.connect();
		if (!db) return batch;
		db.exec("BEGIN");
		try {
			const nodes = [];
			const sent = /* @__PURE__ */ new Set();
			const contains = [];
			const sizeHints = [];
			for (const id of repositories) {
				const repo = this.statement("SELECT node FROM repository WHERE id = ?").get(id);
				if (!repo) continue;
				const top = this.statement(`SELECT c.id AS cid, c.parent AS parent, c.child AS child, c.repository AS repository, c.time AS time, ${NODE_COLUMNS},
            (SELECT count(*) FROM contains g WHERE g.repository = c.repository AND g.parent = c.child) AS children,
            (SELECT m.language FROM contains f JOIN node m ON m.id = f.child WHERE f.repository = c.repository AND f.parent = c.child AND m.kind = 'file' LIMIT 1) AS first_language
          FROM contains c JOIN node n ON n.id = c.child WHERE c.repository = ? AND c.parent = ? ORDER BY c.id`).all(id, repo.node);
				for (const row of top) {
					const child = row.child;
					if (!sent.has(child)) {
						sent.add(child);
						nodes.push(nodeRecord(row));
					}
					contains.push({
						id: row.cid,
						parent: row.parent,
						child,
						repository: id,
						time: row.time
					});
					const language = asLanguage(row.language) ?? (row.kind === "package" ? asLanguage(row.first_language) : null);
					sizeHints.push({
						repository: id,
						node: child,
						children: row.children,
						language
					});
				}
			}
			if (nodes.length) batch.nodes = nodes;
			if (contains.length) batch.contains = contains;
			if (sizeHints.length) batch.sizeHints = sizeHints;
		} finally {
			db.exec("COMMIT");
		}
		return batch;
	}
	/** The run's id as the database has it, or null before there is one. */
	runId() {
		if (!this.connect()) return null;
		return this.statement("SELECT id FROM run LIMIT 1").get()?.id ?? null;
	}
	/** Node rows by id, for a viewer that got rows before their nodes. */
	nodes(ids) {
		const db = this.connect();
		const nodes = [];
		if (db) for (let k = 0; k < ids.length; k += 500) {
			const chunk = ids.slice(k, k + 500);
			const sql = `SELECT ${NODE_COLUMNS} FROM node n WHERE n.id IN (${chunk.map(() => "?").join(",")})`;
			for (const row of db.prepare(sql).all(...chunk)) nodes.push(nodeRecord(row));
		}
		return {
			catchUp: true,
			nodes
		};
	}
	/** The whole run as one batch, for replaying a finished run. */
	recording() {
		const db = this.connect();
		const batch = {};
		if (db) {
			db.exec("BEGIN");
			try {
				const runRow = this.statement("SELECT version, command, id, started, ended FROM run LIMIT 1").get();
				if (runRow) {
					batch.run = runRecord(runRow);
					if (batch.run.ended !== null) batch.ended = batch.run.ended;
				}
				batch.repositories = db.prepare("SELECT id, node, origin, path, branch, partition_name, started FROM repository ORDER BY id").all().map(repositoryRecord);
				batch.nodes = arrayRows(db.prepare(`SELECT ${NODE_COLUMNS} FROM node n ORDER BY n.id`))().map(nodeArray);
				batch.contains = db.prepare("SELECT id, parent, child, repository, time FROM contains ORDER BY id").all().map(containsRecord);
				batch.supertypes = db.prepare("SELECT id, class, supertype, repository, time FROM supertype ORDER BY id").all().map(supertypeRecord);
				if (this.hasTable("binds")) batch.binds = db.prepare("SELECT id, node, type, repository, time FROM binds ORDER BY id").all().map(bindRecord);
				if (this.hasTable("type_edge")) batch.typeEdges = arrayRows(db.prepare("SELECT id, parent, child, kind, time FROM type_edge ORDER BY id"))().map(typeEdgeArray);
				if (this.hasStepTable()) batch.steps = db.prepare(`SELECT ${STEP_COLUMNS} FROM step ORDER BY id`).all().map(stepRecord);
			} finally {
				db.exec("COMMIT");
			}
		}
		const outcomes = new TraceReader(this.tracePath, 0).read().outcomes;
		const runStarted = batch.run?.started ?? 0;
		batch.outcomes = outcomes.filter((o) => this.isCurrent(o, runStarted));
		return batch;
	}
	/**
	* Polls until the run is over and read, or the signal aborts. It waits `interval`
	* milliseconds between polls, and reads again at once while it is behind.
	*/
	async *follow(options = {}) {
		const interval = options.interval ?? 250;
		const untilDone = options.untilDone ?? true;
		while (!options.signal?.aborted) {
			const batch = this.poll();
			if (batch) yield batch;
			if (untilDone && this.done) return;
			if (!this.behind) await sleep$1(interval, options.signal);
		}
	}
	close() {
		this.statements.clear();
		this.tables.clear();
		this.stepIndex = null;
		this.db?.close();
		this.db = null;
	}
	/** A trace row from an older run in the same directory ended before this run started. */
	isCurrent(outcome, runStarted) {
		return runStarted === 0 || outcome.buildEndTime === null || outcome.buildEndTime >= runStarted - 1e3;
	}
	readRun(batch) {
		const row = this.statement("SELECT version, command, id, started, ended FROM run LIMIT 1").get();
		if (!row) return;
		const run = runRecord(row);
		if (this.run && (run.id !== this.run.id || run.started !== this.run.started)) {
			this.resetCursor();
			batch.reset = true;
			this.run = null;
		}
		if (!this.run) {
			this.run = run;
			batch.run = { ...run };
		}
		if (run.ended !== null && this.run.ended === null) {
			this.run.ended = run.ended;
			batch.ended = run.ended;
			this.endedAtPoll = this.polls;
		} else if (run.ended !== null && this.endedAtPoll < 0) this.endedAtPoll = this.polls;
	}
	readRepositories(batch) {
		const rows = this.statement("SELECT id, node, origin, path, branch, partition_name, started FROM repository WHERE id > ? ORDER BY id").all(this.position.repository);
		if (rows.length === 0) return;
		const repositories = rows.map(repositoryRecord);
		for (const r of repositories) if (r.started !== null) {
			this.seenStarts.add(r.id);
			this.position.started = Math.max(this.position.started, r.started);
		}
		this.position.repository = repositories[repositories.length - 1].id;
		batch.repositories = repositories;
	}
	readStarts(batch) {
		if (this.resumed) {
			this.resumed = false;
			for (const row of this.statement("SELECT id FROM repository WHERE started IS NOT NULL AND started < ?").all(this.position.started - START_WINDOW)) this.seenStarts.add(row.id);
		}
		const starts = [];
		const take = (rows) => {
			for (const row of rows) {
				const id = row.id;
				if (!this.seenStarts.has(id)) {
					this.seenStarts.add(id);
					const started = row.started;
					starts.push({
						id,
						started
					});
					this.position.started = Math.max(this.position.started, started);
				}
			}
		};
		take(this.statement("SELECT id, started FROM repository WHERE started IS NOT NULL AND started >= ?").all(this.position.started - START_WINDOW));
		if (this.polls % 20 === 0) {
			if (this.statement("SELECT count(*) AS n FROM repository WHERE started IS NOT NULL").get().n !== this.seenStarts.size) take(this.statement("SELECT id, started FROM repository WHERE started IS NOT NULL").all());
		}
		if (starts.length) batch.starts = starts;
	}
	/**
	* Reads new steps by id, then what changed in the steps sent as open: a new total, or an end
	* read by the step's id once it is open no longer. Only steps sent before can change, so a
	* change never comes ahead of its step.
	*/
	readSteps(batch) {
		if (!this.hasStepTable()) return;
		const sentStep = this.position.step;
		const sentEnded = this.position.stepEnded;
		const rows = this.statement(`SELECT ${STEP_COLUMNS} FROM step WHERE id > ? ORDER BY id LIMIT ?`).all(this.position.step, this.limit);
		if (rows.length >= this.limit) this.behind = true;
		if (rows.length) {
			const steps = rows.map(stepRecord);
			for (const step of steps) if (step.ended === null) this.openTotals.set(step.id, step.total);
			else this.position.stepEnded = Math.max(this.position.stepEnded, step.ended);
			this.position.step = steps[steps.length - 1].id;
			batch.steps = steps;
		}
		const updates = [];
		const ended = (row) => {
			const update = stepUpdate(row);
			this.openTotals.delete(update.id);
			this.position.stepEnded = Math.max(this.position.stepEnded, update.ended ?? 0);
			updates.push(update);
		};
		if (this.stepsResumed) {
			this.stepsResumed = false;
			for (const row of this.statement("SELECT id, total, ended, outcome FROM step WHERE ended >= ? AND id <= ? ORDER BY ended").all(sentEnded - STEP_WINDOW, sentStep)) ended(row);
		}
		const open = /* @__PURE__ */ new Set();
		for (const row of this.statement("SELECT id, total FROM step WHERE ended IS NULL").all()) {
			const id = row.id;
			if (id > this.position.step) continue;
			open.add(id);
			const total = row.total ?? null;
			const known = this.openTotals.get(id);
			this.openTotals.set(id, total);
			if (known !== total && !(known === void 0 && total === null)) updates.push({
				id,
				total,
				ended: null,
				outcome: null
			});
		}
		if (open.size < this.openTotals.size) for (const id of [...this.openTotals.keys()]) {
			if (open.has(id)) continue;
			const row = this.statement("SELECT id, total, ended, outcome FROM step WHERE id = ?").get(id);
			if (row && row.ended !== null) ended(row);
			else this.openTotals.delete(id);
		}
		if (updates.length) batch.stepUpdates = updates;
	}
	/** Whether the database has the step table, which databases from before steps lack. */
	hasStepTable() {
		return this.hasTable("step");
	}
	/** Whether the database has a table. One from before steps or binds lacks theirs. */
	hasTable(name) {
		let found = this.tables.get(name);
		if (found === void 0) {
			found = this.statement("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== void 0;
			this.tables.set(name, found);
		}
		return found;
	}
	/** Whether the step table has an index that starts with its repository, which finds a repository's steps at once. */
	hasStepIndex() {
		if (this.stepIndex === null) this.stepIndex = this.statement("SELECT 1 AS found FROM pragma_index_list('step') l, pragma_index_info(l.name) i WHERE i.seqno = 0 AND i.name = 'repository'").get() !== void 0;
		return this.stepIndex;
	}
	readRows(batch) {
		const nodes = this.statement(`SELECT ${NODE_COLUMNS} FROM node n WHERE n.id > ? ORDER BY n.id LIMIT ?`).all(this.position.node, this.limit).map(nodeRecord);
		if (nodes.length) {
			this.position.node = nodes[nodes.length - 1].id;
			batch.nodes = nodes;
		}
		if (nodes.length >= this.limit) this.behind = true;
		const known = this.position.node;
		const contains = [];
		const containsRows = this.statement("SELECT id, parent, child, repository, time FROM contains WHERE id > ? ORDER BY id LIMIT ?").all(this.position.contains, this.limit);
		for (const row of containsRows) {
			if (row.parent > known || row.child > known) {
				this.behind = true;
				break;
			}
			contains.push(containsRecord(row));
		}
		if (containsRows.length >= this.limit) this.behind = true;
		if (contains.length) {
			this.position.contains = contains[contains.length - 1].id;
			batch.contains = contains;
		}
		const supertypes = [];
		const supertypeRows = this.statement("SELECT id, class, supertype, repository, time FROM supertype WHERE id > ? ORDER BY id LIMIT ?").all(this.position.supertype, this.limit);
		for (const row of supertypeRows) {
			if (row.class > known || row.supertype > known) {
				this.behind = true;
				break;
			}
			supertypes.push(supertypeRecord(row));
		}
		if (supertypeRows.length >= this.limit) this.behind = true;
		if (supertypes.length) {
			this.position.supertype = supertypes[supertypes.length - 1].id;
			batch.supertypes = supertypes;
		}
		if (this.hasTable("binds")) {
			const binds = [];
			const rows = this.statement("SELECT id, node, type, repository, time FROM binds WHERE id > ? ORDER BY id LIMIT ?").all(this.position.binds, this.limit);
			for (const row of rows) {
				if (row.node > known || row.type > known) {
					this.behind = true;
					break;
				}
				binds.push(bindRecord(row));
			}
			if (rows.length >= this.limit) this.behind = true;
			if (binds.length) {
				this.position.binds = binds[binds.length - 1].id;
				batch.binds = binds;
			}
		}
		if (this.hasTable("type_edge")) {
			const edges = [];
			const rows = this.statement("SELECT id, parent, child, kind, time FROM type_edge WHERE id > ? ORDER BY id LIMIT ?").all(this.position.typeEdge, this.limit);
			for (const row of rows) {
				if (row.parent > known || row.child > known) {
					this.behind = true;
					break;
				}
				edges.push(typeEdgeRecord(row));
			}
			if (rows.length >= this.limit) this.behind = true;
			if (edges.length) {
				this.position.typeEdge = edges[edges.length - 1].id;
				batch.typeEdges = edges;
			}
		}
	}
	/** One repository's rows up to the given ids, with the nodes they name: its tree, its supertypes and its binds. */
	wholeTree(repository, max, addNode, contains, supertypes, binds) {
		const rows = this.statement(`SELECT c.id AS cid, c.parent AS parent, c.child AS child, c.repository AS repository, c.time AS time, ${NODE_COLUMNS} FROM contains c JOIN node n ON n.id = c.child WHERE c.repository = ? AND c.id <= ? ORDER BY c.id`).all(repository, max.contains);
		for (const row of rows) {
			addNode(row);
			contains.push({
				id: row.cid,
				parent: row.parent,
				child: row.child,
				repository: row.repository,
				time: row.time
			});
		}
		const supers = this.statement(`SELECT s.id AS sid, s.class AS class, s.supertype AS supertype, s.repository AS repository, s.time AS time, ${NODE_COLUMNS} FROM supertype s JOIN node n ON n.id = s.supertype WHERE s.repository = ? AND s.id <= ? ORDER BY s.id`).all(repository, max.supertype);
		for (const row of supers) {
			addNode(row);
			supertypes.push({
				id: row.sid,
				class: row.class,
				supertype: row.supertype,
				repository: row.repository,
				time: row.time
			});
		}
		if (!this.hasTable("binds")) return;
		const bound = this.statement(`SELECT b.id AS bid, b.node AS node, b.type AS type, b.repository AS repository, b.time AS time, ${NODE_COLUMNS} FROM binds b JOIN node n ON n.id = b.type WHERE b.repository = ? AND b.id <= ? ORDER BY b.id`).all(repository, max.binds);
		for (const row of bound) {
			addNode(row);
			binds.push({
				id: row.bid,
				node: row.node,
				type: row.type,
				repository: row.repository,
				time: row.time
			});
		}
	}
	resetCursor() {
		this.position = {
			node: 0,
			contains: 0,
			supertype: 0,
			repository: 0,
			started: 0,
			trace: this.trace.offset,
			step: 0,
			stepEnded: 0,
			binds: 0,
			typeEdge: 0
		};
		this.seenStarts.clear();
		this.openTotals.clear();
		this.stepsResumed = false;
		this.endedAtPoll = -1;
	}
	/** Opens the database, or notices it was replaced. Returns null while there is none. */
	connect() {
		let st;
		try {
			st = statSync(this.databasePath);
		} catch {
			st = void 0;
		}
		if (!st) {
			if (this.db) this.close();
			return null;
		}
		const walExists = existsSync(`${this.databasePath}-wal`);
		if (this.db) {
			if (st.ino !== this.stamp.ino) {
				this.close();
				if (this.run) {
					this.resetCursor();
					this.run = null;
					this.pendingReset = true;
				}
			} else if (this.immutable && (walExists || st.size !== this.stamp.size || st.mtimeMs !== this.stamp.mtime)) this.close();
			else return this.db;
		} else if (this.run && st.ino !== this.stamp.ino && this.stamp.ino !== 0) {
			this.resetCursor();
			this.run = null;
			this.pendingReset = true;
		}
		this.immutable = !walExists;
		if (this.immutable) {
			const url = pathToFileURL(this.databasePath);
			url.searchParams.set("immutable", "1");
			this.db = new DatabaseSync(url, { readOnly: true });
		} else {
			this.db = new DatabaseSync(this.databasePath, { readOnly: true });
			this.db.exec("PRAGMA busy_timeout = 2000");
		}
		this.stamp = {
			ino: st.ino,
			size: st.size,
			mtime: st.mtimeMs
		};
		return this.db;
	}
	statement(sql) {
		let s = this.statements.get(sql);
		if (!s) {
			s = this.db.prepare(sql);
			this.statements.set(sql, s);
		}
		return s;
	}
};
/** Runs a read made in steps to its end, with no pause. */
function finish(steps) {
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}
/** Runs a read made in steps to its end, awaiting `pause` between them. */
async function finishInSteps(steps, pause) {
	try {
		for (;;) {
			const step = steps.next();
			if (step.done) return step.value;
			await pause();
		}
	} finally {
		steps.return(void 0);
	}
}
function sleep$1(ms, signal) {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});
}
// src/node/runs.ts
/**
* The run directories under a working set's .moderne/build, newest first. A build directory
* is named for its command id, which starts with the time, so names sort by age.
* By default only runs that recorded a code graph count.
*/
function listRuns(workingSet, options = {}) {
	const requireDatabase = options.requireDatabase ?? true;
	const builds = join(workingSet, ".moderne", "build");
	let names;
	try {
		names = readdirSync(builds, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return [];
	}
	names.sort().reverse();
	const runs = [];
	for (const name of names) {
		const run = join(builds, name);
		if (existsSync(join(run, "code-graph.db")) || !requireDatabase && existsSync(join(run, "trace.csv"))) runs.push(run);
	}
	return runs;
}
/** The newest run directory under a working set's .moderne/build, or null. */
function findLatestRun(workingSet, options = {}) {
	return listRuns(workingSet, options)[0] ?? null;
}
// src/source/synthetic-files.ts
var ENVIRONMENTS = [
	"dev",
	"staging",
	"prod"
];
var TERRAFORM_MODULES = [
	"network",
	"cluster",
	"database",
	"storage",
	"iam",
	"dns",
	"monitoring",
	"queue",
	"cache",
	"secrets"
];
function join$1(dir, sub) {
	return dir ? `${dir}/${sub}` : sub;
}
/**
* The files besides the code that a repository holds, as a build of its kind writes them:
* build files, configuration, documentation and images. A repository of Terraform and
* Kubernetes YAML holds only these.
*/
function otherFiles(tool, kind, base, modules, size, random) {
	const files = [];
	const add = (dir, name, language, lines = 30) => {
		files.push({
			dir,
			name,
			language,
			lines
		});
	};
	const maybe = (share) => random() < share;
	add("", "README.md", "text", 80);
	add("", ".gitignore", "text", 20);
	if (maybe(.5)) add("", "LICENSE", "text", 200);
	if (maybe(.85)) add(".github/workflows", "ci.yml", "yaml", 60);
	if (maybe(.4)) add(".github", "dependabot.yml", "yaml", 20);
	const extra = Math.max(0, Math.round(size * 2 * random()));
	if (kind === "infrastructure") {
		const count = Math.max(2, Math.min(10, 2 + Math.round(size * 3)));
		for (const m of TERRAFORM_MODULES.slice(0, count)) {
			for (const name of [
				"main.tf",
				"variables.tf",
				"outputs.tf"
			]) add(`modules/${m}`, name, "hcl", 60);
			if (maybe(.4)) add(`modules/${m}`, "versions.tf", "hcl", 15);
		}
		for (const env of ENVIRONMENTS) {
			add(`environments/${env}`, "main.tf", "hcl", 80);
			add(`environments/${env}`, "terraform.tfvars", "hcl", 25);
			add(`environments/${env}`, "backend.tf", "hcl", 12);
		}
		add("", ".terraform.lock.hcl", "hcl", 120);
		const apps = Math.max(1, Math.min(6, 1 + Math.round(size * 2)));
		for (let k = 0; k < apps; k++) {
			const app = k === 0 ? base : `${base}-${[
				"worker",
				"api",
				"web",
				"jobs",
				"admin"
			][k - 1]}`;
			for (const name of [
				"deployment.yaml",
				"service.yaml",
				"configmap.yaml",
				"ingress.yaml"
			]) add(`k8s/${app}`, name, "yaml", 45);
			if (maybe(.5)) add(`k8s/${app}`, "hpa.yaml", "yaml", 20);
		}
		add(`helm/${base}`, "Chart.yaml", "yaml", 10);
		add(`helm/${base}`, "values.yaml", "yaml", 120);
		for (const name of [
			"deployment.yaml",
			"service.yaml",
			"_helpers.tpl"
		]) add(`helm/${base}/templates`, name, name.endsWith(".tpl") ? "text" : "yaml", 50);
		add(".github/workflows", "terraform.yml", "yaml", 70);
		add("policies", "deny-public-buckets.json", "json", 30);
		add("scripts", "plan.sh", "text", 40);
		return files;
	}
	if (maybe(.45)) add("", "Dockerfile", "docker", 25);
	const resourcesDir = (m) => join$1(m.dir, "src/main/resources");
	if (tool === "maven" || tool === "gradle") {
		if (tool === "maven") {
			add("", "pom.xml", "xml", 180);
			add("", "mvnw", "text", 250);
			add("", "mvnw.cmd", "text", 150);
			add(".mvn/wrapper", "maven-wrapper.properties", "properties", 5);
		} else {
			add("", kind === "kotlin" ? "build.gradle.kts" : "build.gradle", kind === "kotlin" ? "kotlin" : "groovy", 60);
			add("", kind === "kotlin" ? "settings.gradle.kts" : "settings.gradle", kind === "kotlin" ? "kotlin" : "groovy", 10);
			add("", "gradlew", "text", 240);
			add("", "gradlew.bat", "text", 90);
			add("gradle/wrapper", "gradle-wrapper.properties", "properties", 7);
			add("", "gradle.properties", "properties", 8);
			if (maybe(.5)) add("gradle", "libs.versions.toml", "toml", 60);
		}
		for (const m of modules) {
			if (m.aggregator) continue;
			if (m.dir) {
				if (tool === "maven") add(m.dir, "pom.xml", "xml", 90);
				else add(m.dir, kind === "kotlin" ? "build.gradle.kts" : "build.gradle", kind === "kotlin" ? "kotlin" : "groovy", 40);
			}
			if (kind === "kotlin") {
				const res = join$1(m.dir, "src/main/res");
				add(join$1(m.dir, "src/main"), "AndroidManifest.xml", "xml", 40);
				add(`${res}/values`, "strings.xml", "xml", 60);
				add(`${res}/values`, "colors.xml", "xml", 20);
				add(`${res}/layout`, "activity_main.xml", "xml", 50);
				for (let k = 0; k < 1 + extra; k++) add(`${res}/drawable`, `ic_${[
					"home",
					"list",
					"detail",
					"search",
					"user",
					"pay"
				][k % 6]}.png`, "other", 0);
				continue;
			}
			const dir = resourcesDir(m);
			if (maybe(.6)) add(dir, "application.yml", "yaml", 40);
			else add(dir, "application.properties", "properties", 25);
			if (maybe(.5)) add(dir, "logback-spring.xml", "xml", 35);
			if (maybe(.4)) {
				add(`${dir}/db/migration`, "V1__init.sql", "sql", 80);
				if (maybe(.5)) add(`${dir}/db/migration`, "V2__add_index.sql", "sql", 10);
			}
			if (maybe(.35)) {
				add(`${dir}/templates`, "index.html", "text", 60);
				for (let k = 0; k < extra; k++) add(`${dir}/templates`, `${[
					"list",
					"form",
					"detail",
					"error",
					"layout"
				][k % 5]}.html`, "text", 50);
				add(`${dir}/static/css`, "app.css", "text", 120);
				add(`${dir}/static/images`, "logo.png", "other", 0);
			}
			add(join$1(m.dir, "src/test/resources"), "application-test.yml", "yaml", 15);
		}
		return files;
	}
	if (tool === "npm") {
		add("", "package.json", "json", 60);
		add("", "package-lock.json", "json", 9e3);
		add("", "tsconfig.json", "json", 25);
		if (maybe(.6)) add("", ".eslintrc.json", "json", 30);
		if (maybe(.4)) add("", "angular.json", "json", 100);
		add("", ".prettierrc", "text", 6);
		add("src", "index.html", "text", 20);
		add("src", "styles.css", "text", 150);
		add("src/assets", "logo.png", "other", 0);
		for (let k = 0; k < extra; k++) add("src/assets/icons", `${[
			"home",
			"cart",
			"user",
			"search",
			"menu"
		][k % 5]}.svg`, "other", 0);
		if (maybe(.5)) add("", "nginx.conf", "text", 30);
		return files;
	}
	if (tool === "python") {
		add("", "pyproject.toml", "toml", 50);
		add("", "requirements.txt", "text", 25);
		if (maybe(.5)) add("", "setup.cfg", "text", 30);
		add("", "tox.ini", "text", 20);
		add("config", "settings.yaml", "yaml", 40);
		if (maybe(.5)) add("data", "schema.sql", "sql", 60);
		for (let k = 0; k < extra; k++) add("notebooks", `${[
			"explore",
			"train",
			"report",
			"clean"
		][k % 4]}.ipynb`, "json", 400);
		return files;
	}
	if (tool === "go") {
		add("", "go.mod", "go", 20);
		add("", "go.sum", "text", 120);
		add("", "Makefile", "text", 40);
		add("", ".golangci.yml", "yaml", 30);
		add("", "config.yaml", "yaml", 25);
		if (maybe(.5)) add("api", `${base.replace(/-/g, "_")}.proto`, "protobuf", 80);
		return files;
	}
	return files;
}
// src/source/synthetic-members.ts
/**
* The methods and fields of the library types a made-up repository's code refers to, as type
* attribution sees them, so a build can walk from a type to its members and on to the types
* in their signatures. A method is written `name(parameter types):return type`, with `!` and
* the types it throws after. A field is written `name:type`. Type arguments are written in
* angle brackets, and count as types in the signature.
*/
var MEMBERS = {
	"java.lang.Object": "equals(java.lang.Object):boolean; hashCode():int; toString():java.lang.String; getClass():java.lang.Class",
	"java.lang.Class": "getName():java.lang.String; getSimpleName():java.lang.String; isInstance(java.lang.Object):boolean; getDeclaredFields():java.lang.reflect.Field[]; getDeclaredMethods():java.lang.reflect.Method[]; getPackage():java.lang.Package",
	"java.lang.reflect.Field": "getName():java.lang.String; getType():java.lang.Class; get(java.lang.Object):java.lang.Object!java.lang.IllegalAccessException",
	"java.lang.reflect.Method": "getName():java.lang.String; getReturnType():java.lang.Class; getParameterTypes():java.lang.Class[]; invoke(java.lang.Object,java.lang.Object[]):java.lang.Object!java.lang.IllegalAccessException,java.lang.reflect.InvocationTargetException",
	"java.lang.Package": "getName():java.lang.String",
	"java.lang.String": "length():int; isBlank():boolean; charAt(int):char; substring(int,int):java.lang.String; split(java.lang.String):java.lang.String[]; format(java.lang.String,java.lang.Object[]):java.lang.String; chars():java.util.stream.IntStream; lines():java.util.stream.Stream<java.lang.String>; getBytes(java.nio.charset.Charset):byte[]; CASE_INSENSITIVE_ORDER:java.util.Comparator<java.lang.String>",
	"java.lang.CharSequence": "length():int; chars():java.util.stream.IntStream; subSequence(int,int):java.lang.CharSequence",
	"java.lang.Comparable": "compareTo(java.lang.Object):int",
	"java.lang.Iterable": "iterator():java.util.Iterator; forEach(java.util.function.Consumer):void; spliterator():java.util.Spliterator",
	"java.lang.AutoCloseable": "close():void!java.lang.Exception",
	"java.lang.Runnable": "run():void",
	"java.lang.Integer": "valueOf(int):java.lang.Integer; parseInt(java.lang.String):int!java.lang.NumberFormatException; intValue():int; compare(int,int):int",
	"java.lang.Long": "valueOf(long):java.lang.Long; parseLong(java.lang.String):long!java.lang.NumberFormatException; longValue():long",
	"java.lang.Boolean": "valueOf(boolean):java.lang.Boolean; parseBoolean(java.lang.String):boolean; TRUE:java.lang.Boolean",
	"java.lang.Number": "intValue():int; doubleValue():double",
	"java.lang.Throwable": "getMessage():java.lang.String; getCause():java.lang.Throwable; getStackTrace():java.lang.StackTraceElement[]; addSuppressed(java.lang.Throwable):void",
	"java.lang.StackTraceElement": "getMethodName():java.lang.String; getClassName():java.lang.String; getLineNumber():int",
	"java.lang.Enum": "name():java.lang.String; ordinal():int; valueOf(java.lang.Class,java.lang.String):java.lang.Enum",
	"java.lang.StringBuilder": "append(java.lang.String):java.lang.StringBuilder; insert(int,java.lang.String):java.lang.StringBuilder; reverse():java.lang.StringBuilder",
	"java.lang.Math": "max(int,int):int; abs(long):long; round(double):long",
	"java.lang.System": "out:java.io.PrintStream; currentTimeMillis():long; getenv(java.lang.String):java.lang.String; getProperty(java.lang.String):java.lang.String",
	"java.lang.Record": "equals(java.lang.Object):boolean",
	"java.io.PrintStream": "println(java.lang.String):void; printf(java.lang.String,java.lang.Object[]):java.io.PrintStream",
	"java.io.InputStream": "read():int!java.io.IOException; readAllBytes():byte[]!java.io.IOException; transferTo(java.io.OutputStream):long!java.io.IOException",
	"java.io.OutputStream": "write(byte[]):void!java.io.IOException; flush():void!java.io.IOException",
	"java.io.File": "getPath():java.lang.String; exists():boolean; toPath():java.nio.file.Path",
	"java.nio.file.Path": "of(java.lang.String,java.lang.String[]):java.nio.file.Path; resolve(java.lang.String):java.nio.file.Path; getFileName():java.nio.file.Path; toFile():java.io.File",
	"java.nio.file.Files": "readString(java.nio.file.Path):java.lang.String!java.io.IOException; lines(java.nio.file.Path):java.util.stream.Stream<java.lang.String>!java.io.IOException; walk(java.nio.file.Path,java.nio.file.FileVisitOption[]):java.util.stream.Stream<java.nio.file.Path>!java.io.IOException; exists(java.nio.file.Path,java.nio.file.LinkOption[]):boolean",
	"java.nio.charset.Charset": "forName(java.lang.String):java.nio.charset.Charset; name():java.lang.String; defaultCharset():java.nio.charset.Charset",
	"java.net.URI": "create(java.lang.String):java.net.URI; getPath():java.lang.String; resolve(java.lang.String):java.net.URI",
	"java.util.Iterator": "hasNext():boolean; next():java.lang.Object; remove():void",
	"java.util.ListIterator": "hasPrevious():boolean; previous():java.lang.Object; set(java.lang.Object):void",
	"java.util.Spliterator": "tryAdvance(java.util.function.Consumer):boolean; trySplit():java.util.Spliterator; estimateSize():long",
	"java.util.Collection": "size():int; isEmpty():boolean; contains(java.lang.Object):boolean; add(java.lang.Object):boolean; stream():java.util.stream.Stream; removeIf(java.util.function.Predicate):boolean; toArray(java.util.function.IntFunction):java.lang.Object[]",
	"java.util.List": "get(int):java.lang.Object; of(java.lang.Object[]):java.util.List; subList(int,int):java.util.List; sort(java.util.Comparator):void; listIterator():java.util.ListIterator; copyOf(java.util.Collection):java.util.List",
	"java.util.Set": "of(java.lang.Object[]):java.util.Set; copyOf(java.util.Collection):java.util.Set",
	"java.util.Map": "get(java.lang.Object):java.lang.Object; put(java.lang.Object,java.lang.Object):java.lang.Object; entrySet():java.util.Set<java.util.Map$Entry>; keySet():java.util.Set; values():java.util.Collection; computeIfAbsent(java.lang.Object,java.util.function.Function):java.lang.Object; forEach(java.util.function.BiConsumer):void; merge(java.lang.Object,java.lang.Object,java.util.function.BiFunction):java.lang.Object; of():java.util.Map",
	"java.util.Map$Entry": "getKey():java.lang.Object; getValue():java.lang.Object; comparingByKey():java.util.Comparator",
	"java.util.Optional": "of(java.lang.Object):java.util.Optional; ofNullable(java.lang.Object):java.util.Optional; empty():java.util.Optional; map(java.util.function.Function):java.util.Optional; flatMap(java.util.function.Function):java.util.Optional; filter(java.util.function.Predicate):java.util.Optional; orElse(java.lang.Object):java.lang.Object; orElseThrow(java.util.function.Supplier):java.lang.Object!java.lang.Throwable; ifPresent(java.util.function.Consumer):void; stream():java.util.stream.Stream",
	"java.util.Objects": "requireNonNull(java.lang.Object,java.lang.String):java.lang.Object; equals(java.lang.Object,java.lang.Object):boolean; hash(java.lang.Object[]):int",
	"java.util.Collections": "emptyList():java.util.List; unmodifiableMap(java.util.Map):java.util.Map; sort(java.util.List,java.util.Comparator):void",
	"java.util.Arrays": "asList(java.lang.Object[]):java.util.List; stream(java.lang.Object[]):java.util.stream.Stream; sort(java.lang.Object[],java.util.Comparator):void",
	"java.util.Comparator": "compare(java.lang.Object,java.lang.Object):int; comparing(java.util.function.Function):java.util.Comparator; thenComparing(java.util.Comparator):java.util.Comparator; reversed():java.util.Comparator; naturalOrder():java.util.Comparator",
	"java.util.UUID": "randomUUID():java.util.UUID; fromString(java.lang.String):java.util.UUID",
	"java.util.OptionalDouble": "getAsDouble():double; orElse(double):double",
	"java.util.IntSummaryStatistics": "getMax():int; getAverage():double",
	"java.util.stream.BaseStream": "iterator():java.util.Iterator; parallel():java.util.stream.BaseStream; onClose(java.lang.Runnable):java.util.stream.BaseStream",
	"java.util.stream.Stream": "map(java.util.function.Function):java.util.stream.Stream; filter(java.util.function.Predicate):java.util.stream.Stream; flatMap(java.util.function.Function):java.util.stream.Stream; collect(java.util.stream.Collector):java.lang.Object; forEach(java.util.function.Consumer):void; toList():java.util.List; sorted(java.util.Comparator):java.util.stream.Stream; findFirst():java.util.Optional; reduce(java.lang.Object,java.util.function.BinaryOperator):java.lang.Object; mapToInt(java.util.function.ToIntFunction):java.util.stream.IntStream; anyMatch(java.util.function.Predicate):boolean; of(java.lang.Object[]):java.util.stream.Stream; iterate(java.lang.Object,java.util.function.UnaryOperator):java.util.stream.Stream; generate(java.util.function.Supplier):java.util.stream.Stream",
	"java.util.stream.IntStream": "sum():int; range(int,int):java.util.stream.IntStream; boxed():java.util.stream.Stream<java.lang.Integer>; average():java.util.OptionalDouble; mapToObj(java.util.function.IntFunction):java.util.stream.Stream; summaryStatistics():java.util.IntSummaryStatistics",
	"java.util.stream.Collectors": "toList():java.util.stream.Collector; toSet():java.util.stream.Collector; toMap(java.util.function.Function,java.util.function.Function):java.util.stream.Collector; groupingBy(java.util.function.Function):java.util.stream.Collector<java.lang.Object,java.lang.Object,java.util.Map>; joining(java.lang.CharSequence):java.util.stream.Collector; counting():java.util.stream.Collector<java.lang.Object,java.lang.Object,java.lang.Long>",
	"java.util.stream.Collector": "supplier():java.util.function.Supplier; accumulator():java.util.function.BiConsumer; combiner():java.util.function.BinaryOperator; finisher():java.util.function.Function; characteristics():java.util.Set<java.util.stream.Collector$Characteristics>",
	"java.util.stream.Collector$Characteristics": "CONCURRENT:java.util.stream.Collector$Characteristics; IDENTITY_FINISH:java.util.stream.Collector$Characteristics",
	"java.util.function.Function": "apply(java.lang.Object):java.lang.Object; andThen(java.util.function.Function):java.util.function.Function; compose(java.util.function.Function):java.util.function.Function; identity():java.util.function.Function",
	"java.util.function.BiFunction": "apply(java.lang.Object,java.lang.Object):java.lang.Object; andThen(java.util.function.Function):java.util.function.BiFunction",
	"java.util.function.Supplier": "get():java.lang.Object",
	"java.util.function.Consumer": "accept(java.lang.Object):void; andThen(java.util.function.Consumer):java.util.function.Consumer",
	"java.util.function.BiConsumer": "accept(java.lang.Object,java.lang.Object):void; andThen(java.util.function.BiConsumer):java.util.function.BiConsumer",
	"java.util.function.Predicate": "test(java.lang.Object):boolean; negate():java.util.function.Predicate; and(java.util.function.Predicate):java.util.function.Predicate; not(java.util.function.Predicate):java.util.function.Predicate",
	"java.util.function.BinaryOperator": "minBy(java.util.Comparator):java.util.function.BinaryOperator; maxBy(java.util.Comparator):java.util.function.BinaryOperator",
	"java.util.function.UnaryOperator": "identity():java.util.function.UnaryOperator",
	"java.util.function.IntFunction": "apply(int):java.lang.Object",
	"java.util.function.ToIntFunction": "applyAsInt(java.lang.Object):int",
	"java.util.concurrent.Future": "get():java.lang.Object!java.lang.InterruptedException,java.util.concurrent.ExecutionException; cancel(boolean):boolean; isDone():boolean",
	"java.util.concurrent.CompletionStage": "thenAccept(java.util.function.Consumer):java.util.concurrent.CompletionStage; toCompletableFuture():java.util.concurrent.CompletableFuture",
	"java.util.concurrent.CompletableFuture": "supplyAsync(java.util.function.Supplier):java.util.concurrent.CompletableFuture; thenApply(java.util.function.Function):java.util.concurrent.CompletableFuture; thenCompose(java.util.function.Function):java.util.concurrent.CompletableFuture; exceptionally(java.util.function.Function):java.util.concurrent.CompletableFuture; allOf(java.util.concurrent.CompletableFuture[]):java.util.concurrent.CompletableFuture; join():java.lang.Object",
	"java.util.concurrent.Callable": "call():java.lang.Object!java.lang.Exception",
	"java.util.concurrent.Executor": "execute(java.lang.Runnable):void",
	"java.util.concurrent.ExecutorService": "submit(java.util.concurrent.Callable):java.util.concurrent.Future; invokeAll(java.util.Collection):java.util.List!java.lang.InterruptedException; shutdown():void; awaitTermination(long,java.util.concurrent.TimeUnit):boolean!java.lang.InterruptedException",
	"java.util.concurrent.TimeUnit": "SECONDS:java.util.concurrent.TimeUnit; MILLISECONDS:java.util.concurrent.TimeUnit; sleep(long):void!java.lang.InterruptedException; toMillis(long):long",
	"java.util.concurrent.ConcurrentMap": "putIfAbsent(java.lang.Object,java.lang.Object):java.lang.Object; replace(java.lang.Object,java.lang.Object):java.lang.Object",
	"java.time.Instant": "now():java.time.Instant; parse(java.lang.CharSequence):java.time.Instant; plus(java.time.temporal.TemporalAmount):java.time.Instant; isBefore(java.time.Instant):boolean; toEpochMilli():long; atZone(java.time.ZoneId):java.time.ZonedDateTime",
	"java.time.Duration": "ofSeconds(long):java.time.Duration; ofMillis(long):java.time.Duration; between(java.time.temporal.Temporal,java.time.temporal.Temporal):java.time.Duration; toMillis():long",
	"java.time.LocalDate": "now():java.time.LocalDate; of(int,int,int):java.time.LocalDate; parse(java.lang.CharSequence):java.time.LocalDate; plusDays(long):java.time.LocalDate; getDayOfWeek():java.time.DayOfWeek; atStartOfDay():java.time.LocalDateTime",
	"java.time.LocalDateTime": "now():java.time.LocalDateTime; toLocalDate():java.time.LocalDate; format(java.time.format.DateTimeFormatter):java.lang.String",
	"java.time.ZonedDateTime": "toLocalDate():java.time.LocalDate; toInstant():java.time.Instant; getZone():java.time.ZoneId",
	"java.time.ZoneId": "of(java.lang.String):java.time.ZoneId; systemDefault():java.time.ZoneId; getId():java.lang.String",
	"java.time.DayOfWeek": "MONDAY:java.time.DayOfWeek; getValue():int",
	"java.time.Clock": "systemUTC():java.time.Clock; instant():java.time.Instant; getZone():java.time.ZoneId",
	"java.time.format.DateTimeFormatter": "ofPattern(java.lang.String):java.time.format.DateTimeFormatter; ISO_LOCAL_DATE:java.time.format.DateTimeFormatter; format(java.time.temporal.TemporalAccessor):java.lang.String",
	"java.time.temporal.Temporal": "plus(long,java.time.temporal.TemporalUnit):java.time.temporal.Temporal; until(java.time.temporal.Temporal,java.time.temporal.TemporalUnit):long",
	"java.time.temporal.TemporalUnit": "getDuration():java.time.Duration; isDateBased():boolean",
	"java.math.BigDecimal": "add(java.math.BigDecimal):java.math.BigDecimal; multiply(java.math.BigDecimal):java.math.BigDecimal; valueOf(long):java.math.BigDecimal; setScale(int,java.math.RoundingMode):java.math.BigDecimal; ZERO:java.math.BigDecimal",
	"java.math.RoundingMode": "HALF_UP:java.math.RoundingMode",
	"org.slf4j.Logger": "info(java.lang.String,java.lang.Object[]):void; warn(java.lang.String,java.lang.Throwable):void; error(java.lang.String,java.lang.Throwable):void; debug(java.lang.String):void; isDebugEnabled():boolean; atInfo():org.slf4j.spi.LoggingEventBuilder",
	"org.slf4j.spi.LoggingEventBuilder": "log(java.lang.String):void; addKeyValue(java.lang.String,java.lang.Object):org.slf4j.spi.LoggingEventBuilder; setCause(java.lang.Throwable):org.slf4j.spi.LoggingEventBuilder",
	"org.slf4j.LoggerFactory": "getLogger(java.lang.Class):org.slf4j.Logger; getILoggerFactory():org.slf4j.ILoggerFactory",
	"org.slf4j.ILoggerFactory": "getLogger(java.lang.String):org.slf4j.Logger",
	"org.springframework.http.HttpEntity": "getHeaders():org.springframework.http.HttpHeaders; getBody():java.lang.Object; hasBody():boolean",
	"org.springframework.http.ResponseEntity": "ok(java.lang.Object):org.springframework.http.ResponseEntity; status(org.springframework.http.HttpStatusCode):org.springframework.http.ResponseEntity$BodyBuilder; created(java.net.URI):org.springframework.http.ResponseEntity$BodyBuilder; notFound():org.springframework.http.ResponseEntity$HeadersBuilder; getStatusCode():org.springframework.http.HttpStatusCode",
	"org.springframework.http.ResponseEntity$BodyBuilder": "body(java.lang.Object):org.springframework.http.ResponseEntity; contentType(org.springframework.http.MediaType):org.springframework.http.ResponseEntity$BodyBuilder",
	"org.springframework.http.ResponseEntity$HeadersBuilder": "build():org.springframework.http.ResponseEntity; header(java.lang.String,java.lang.String[]):org.springframework.http.ResponseEntity$HeadersBuilder",
	"org.springframework.http.HttpHeaders": "getFirst(java.lang.String):java.lang.String; setContentType(org.springframework.http.MediaType):void; CONTENT_TYPE:java.lang.String",
	"org.springframework.http.MediaType": "APPLICATION_JSON:org.springframework.http.MediaType; parseMediaType(java.lang.String):org.springframework.http.MediaType",
	"org.springframework.http.HttpStatusCode": "value():int; is2xxSuccessful():boolean; valueOf(int):org.springframework.http.HttpStatusCode",
	"org.springframework.http.HttpStatus": "OK:org.springframework.http.HttpStatus; NOT_FOUND:org.springframework.http.HttpStatus; valueOf(int):org.springframework.http.HttpStatus; getReasonPhrase():java.lang.String; series():org.springframework.http.HttpStatus$Series",
	"org.springframework.http.HttpStatus$Series": "SUCCESSFUL:org.springframework.http.HttpStatus$Series",
	"org.springframework.http.HttpRequest": "getMethod():org.springframework.http.HttpMethod; getURI():java.net.URI",
	"org.springframework.http.HttpMethod": "GET:org.springframework.http.HttpMethod; valueOf(java.lang.String):org.springframework.http.HttpMethod",
	"org.springframework.http.client.ClientHttpResponse": "getStatusCode():org.springframework.http.HttpStatusCode!java.io.IOException; getBody():java.io.InputStream!java.io.IOException",
	"org.springframework.web.client.RestClient": "create(java.lang.String):org.springframework.web.client.RestClient; builder():org.springframework.web.client.RestClient$Builder; get():org.springframework.web.client.RestClient$RequestHeadersUriSpec; post():org.springframework.web.client.RestClient$RequestBodyUriSpec",
	"org.springframework.web.client.RestClient$Builder": "baseUrl(java.lang.String):org.springframework.web.client.RestClient$Builder; defaultHeader(java.lang.String,java.lang.String[]):org.springframework.web.client.RestClient$Builder; build():org.springframework.web.client.RestClient",
	"org.springframework.web.client.RestClient$RequestHeadersUriSpec": "uri(java.lang.String,java.lang.Object[]):org.springframework.web.client.RestClient$RequestHeadersSpec",
	"org.springframework.web.client.RestClient$RequestHeadersSpec": "retrieve():org.springframework.web.client.RestClient$ResponseSpec; header(java.lang.String,java.lang.String[]):org.springframework.web.client.RestClient$RequestHeadersSpec",
	"org.springframework.web.client.RestClient$RequestBodyUriSpec": "uri(java.net.URI):org.springframework.web.client.RestClient$RequestBodySpec",
	"org.springframework.web.client.RestClient$RequestBodySpec": "body(java.lang.Object):org.springframework.web.client.RestClient$RequestBodySpec; contentType(org.springframework.http.MediaType):org.springframework.web.client.RestClient$RequestBodySpec",
	"org.springframework.web.client.RestClient$ResponseSpec": "body(java.lang.Class):java.lang.Object; toEntity(java.lang.Class):org.springframework.http.ResponseEntity; onStatus(java.util.function.Predicate,org.springframework.web.client.RestClient$ResponseSpec$ErrorHandler):org.springframework.web.client.RestClient$ResponseSpec",
	"org.springframework.web.client.RestClient$ResponseSpec$ErrorHandler": "handle(org.springframework.http.HttpRequest,org.springframework.http.client.ClientHttpResponse):void!java.io.IOException",
	"org.springframework.data.repository.CrudRepository": "save(java.lang.Object):java.lang.Object; findById(java.lang.Object):java.util.Optional; findAll():java.lang.Iterable; existsById(java.lang.Object):boolean; deleteById(java.lang.Object):void; count():long",
	"org.springframework.data.repository.PagingAndSortingRepository": "findAll(org.springframework.data.domain.Sort):java.lang.Iterable; findAll(org.springframework.data.domain.Pageable):org.springframework.data.domain.Page",
	"org.springframework.data.jpa.repository.JpaRepository": "flush():void; saveAllAndFlush(java.lang.Iterable):java.util.List; getReferenceById(java.lang.Object):java.lang.Object; findAll(org.springframework.data.domain.Example):java.util.List",
	"org.springframework.data.domain.Example": "of(java.lang.Object):org.springframework.data.domain.Example; getProbe():java.lang.Object",
	"org.springframework.data.domain.Sort": "by(java.lang.String[]):org.springframework.data.domain.Sort; ascending():org.springframework.data.domain.Sort; and(org.springframework.data.domain.Sort):org.springframework.data.domain.Sort",
	"org.springframework.data.domain.Pageable": "getPageNumber():int; getSort():org.springframework.data.domain.Sort; next():org.springframework.data.domain.Pageable; ofSize(int):org.springframework.data.domain.Pageable",
	"org.springframework.data.domain.Page": "getTotalElements():long; map(java.util.function.Function):org.springframework.data.domain.Page; empty():org.springframework.data.domain.Page",
	"org.springframework.data.domain.Slice": "getContent():java.util.List; hasNext():boolean; nextPageable():org.springframework.data.domain.Pageable",
	"org.springframework.data.util.Streamable": "stream():java.util.stream.Stream; toList():java.util.List; filter(java.util.function.Predicate):org.springframework.data.util.Streamable",
	"org.springframework.kafka.core.KafkaTemplate": "send(java.lang.String,java.lang.Object):java.util.concurrent.CompletableFuture<org.springframework.kafka.support.SendResult>; flush():void",
	"org.springframework.kafka.support.SendResult": "getRecordMetadata():org.apache.kafka.clients.producer.RecordMetadata; getProducerRecord():org.apache.kafka.clients.producer.ProducerRecord",
	"org.apache.kafka.clients.producer.RecordMetadata": "offset():long; partition():int; topic():java.lang.String",
	"org.apache.kafka.clients.producer.ProducerRecord": "key():java.lang.Object; value():java.lang.Object; headers():org.apache.kafka.common.header.Headers",
	"org.apache.kafka.common.header.Headers": "add(java.lang.String,byte[]):org.apache.kafka.common.header.Headers; lastHeader(java.lang.String):org.apache.kafka.common.header.Header",
	"org.apache.kafka.common.header.Header": "key():java.lang.String; value():byte[]",
	"com.fasterxml.jackson.databind.ObjectMapper": "readValue(java.lang.String,java.lang.Class):java.lang.Object!com.fasterxml.jackson.core.JsonProcessingException; writeValueAsString(java.lang.Object):java.lang.String!com.fasterxml.jackson.core.JsonProcessingException; readTree(java.lang.String):com.fasterxml.jackson.databind.JsonNode!com.fasterxml.jackson.core.JsonProcessingException; convertValue(java.lang.Object,java.lang.Class):java.lang.Object; configure(com.fasterxml.jackson.databind.DeserializationFeature,boolean):com.fasterxml.jackson.databind.ObjectMapper",
	"com.fasterxml.jackson.databind.JsonNode": "get(java.lang.String):com.fasterxml.jackson.databind.JsonNode; path(java.lang.String):com.fasterxml.jackson.databind.JsonNode; asText():java.lang.String; elements():java.util.Iterator<com.fasterxml.jackson.databind.JsonNode>",
	"com.fasterxml.jackson.databind.DeserializationFeature": "FAIL_ON_UNKNOWN_PROPERTIES:com.fasterxml.jackson.databind.DeserializationFeature",
	"com.fasterxml.jackson.core.JsonProcessingException": "getOriginalMessage():java.lang.String; getLocation():com.fasterxml.jackson.core.JsonLocation",
	"com.fasterxml.jackson.core.JsonLocation": "getLineNr():int",
	"io.micrometer.core.instrument.MeterRegistry": "counter(java.lang.String,java.lang.String[]):io.micrometer.core.instrument.Counter; timer(java.lang.String,java.lang.String[]):io.micrometer.core.instrument.Timer",
	"io.micrometer.core.instrument.Counter": "increment():void; count():double",
	"io.micrometer.core.instrument.Timer": "record(java.lang.Runnable):void; start():io.micrometer.core.instrument.Timer$Sample; totalTime(java.util.concurrent.TimeUnit):double",
	"io.micrometer.core.instrument.Timer$Sample": "stop(io.micrometer.core.instrument.Timer):long",
	"org.springframework.test.web.servlet.MockMvc": "perform(org.springframework.test.web.servlet.RequestBuilder):org.springframework.test.web.servlet.ResultActions!java.lang.Exception",
	"org.springframework.test.web.servlet.ResultActions": "andExpect(org.springframework.test.web.servlet.ResultMatcher):org.springframework.test.web.servlet.ResultActions!java.lang.Exception; andReturn():org.springframework.test.web.servlet.MvcResult",
	"org.springframework.test.web.servlet.ResultMatcher": "match(org.springframework.test.web.servlet.MvcResult):void!java.lang.Exception",
	"org.springframework.test.web.servlet.MvcResult": "getResponse():org.springframework.mock.web.MockHttpServletResponse",
	"org.springframework.mock.web.MockHttpServletResponse": "getContentAsString():java.lang.String; getStatus():int",
	"org.junit.jupiter.api.Assertions": "assertEquals(java.lang.Object,java.lang.Object):void; assertTrue(boolean):void; assertNotNull(java.lang.Object):void; assertThrows(java.lang.Class,org.junit.jupiter.api.function.Executable):java.lang.Throwable",
	"org.junit.jupiter.api.function.Executable": "execute():void!java.lang.Throwable",
	"org.assertj.core.api.Assertions": "assertThat(java.lang.String):org.assertj.core.api.AbstractStringAssert; assertThat(java.util.List):org.assertj.core.api.ListAssert; assertThatThrownBy(org.assertj.core.api.ThrowableAssert$ThrowingCallable):org.assertj.core.api.AbstractThrowableAssert",
	"org.assertj.core.api.AbstractStringAssert": "isEqualTo(java.lang.Object):org.assertj.core.api.AbstractStringAssert; contains(java.lang.CharSequence[]):org.assertj.core.api.AbstractStringAssert",
	"org.assertj.core.api.ListAssert": "hasSize(int):org.assertj.core.api.ListAssert; containsExactly(java.lang.Object[]):org.assertj.core.api.ListAssert; extracting(java.util.function.Function):org.assertj.core.api.ListAssert",
	"org.assertj.core.api.AbstractThrowableAssert": "isInstanceOf(java.lang.Class):org.assertj.core.api.AbstractThrowableAssert; hasMessageContaining(java.lang.String):org.assertj.core.api.AbstractThrowableAssert",
	"org.assertj.core.api.ThrowableAssert$ThrowingCallable": "call():void!java.lang.Throwable",
	"org.mockito.Mockito": "mock(java.lang.Class):java.lang.Object; when(java.lang.Object):org.mockito.stubbing.OngoingStubbing; verify(java.lang.Object):java.lang.Object; times(int):org.mockito.verification.VerificationMode; never():org.mockito.verification.VerificationMode",
	"org.mockito.stubbing.OngoingStubbing": "thenReturn(java.lang.Object):org.mockito.stubbing.OngoingStubbing; thenThrow(java.lang.Throwable[]):org.mockito.stubbing.OngoingStubbing; thenAnswer(org.mockito.stubbing.Answer):org.mockito.stubbing.OngoingStubbing",
	"org.mockito.stubbing.Answer": "answer(org.mockito.invocation.InvocationOnMock):java.lang.Object!java.lang.Throwable",
	"org.mockito.invocation.InvocationOnMock": "getArgument(int):java.lang.Object; getMethod():java.lang.reflect.Method",
	"org.mockito.verification.VerificationMode": "description(java.lang.String):org.mockito.verification.VerificationMode",
	"org.mockito.ArgumentMatchers": "any(java.lang.Class):java.lang.Object; eq(java.lang.Object):java.lang.Object; argThat(org.mockito.ArgumentMatcher):java.lang.Object",
	"org.mockito.ArgumentMatcher": "matches(java.lang.Object):boolean",
	"org.junit.Assert": "assertEquals(java.lang.Object,java.lang.Object):void; assertTrue(boolean):void",
	"kotlin.Any": "equals(kotlin.Any):kotlin.Boolean; hashCode():kotlin.Int; toString():kotlin.String",
	"kotlin.String": "length:kotlin.Int; plus(kotlin.Any):kotlin.String; substring(kotlin.Int,kotlin.Int):kotlin.String; split(kotlin.String[]):kotlin.collections.List<kotlin.String>; trim():kotlin.String; lines():kotlin.collections.List<kotlin.String>",
	"kotlin.Int": "plus(kotlin.Int):kotlin.Int; toLong():kotlin.Long; rangeTo(kotlin.Int):kotlin.ranges.IntRange",
	"kotlin.ranges.IntRange": "first:kotlin.Int; last:kotlin.Int; step(kotlin.Int):kotlin.ranges.IntProgression",
	"kotlin.ranges.IntProgression": "reversed():kotlin.ranges.IntProgression; iterator():kotlin.collections.IntIterator",
	"kotlin.collections.IntIterator": "nextInt():kotlin.Int",
	"kotlin.Result": "getOrNull():kotlin.Any; exceptionOrNull():kotlin.Throwable; map(kotlin.jvm.functions.Function1):kotlin.Result; onFailure(kotlin.jvm.functions.Function1):kotlin.Result; success(kotlin.Any):kotlin.Result",
	"kotlin.Throwable": "message:kotlin.String; cause:kotlin.Throwable; stackTrace:java.lang.StackTraceElement[]",
	"kotlin.collections.Collection": "size:kotlin.Int; isEmpty():kotlin.Boolean; containsAll(kotlin.collections.Collection):kotlin.Boolean",
	"kotlin.collections.List": "get(kotlin.Int):kotlin.Any; map(kotlin.jvm.functions.Function1):kotlin.collections.List; filter(kotlin.jvm.functions.Function1):kotlin.collections.List; firstOrNull():kotlin.Any; groupBy(kotlin.jvm.functions.Function1):kotlin.collections.Map; asSequence():kotlin.sequences.Sequence; joinToString(kotlin.CharSequence):kotlin.String",
	"kotlin.collections.Map": "get(kotlin.Any):kotlin.Any; keys:kotlin.collections.Set; values:kotlin.collections.Collection; mapValues(kotlin.jvm.functions.Function1):kotlin.collections.Map",
	"kotlin.collections.Set": "contains(kotlin.Any):kotlin.Boolean",
	"kotlin.collections.Iterator": "next():kotlin.Any; hasNext():kotlin.Boolean",
	"kotlin.sequences.Sequence": "iterator():kotlin.collections.Iterator; map(kotlin.jvm.functions.Function1):kotlin.sequences.Sequence; toList():kotlin.collections.List; take(kotlin.Int):kotlin.sequences.Sequence",
	"kotlin.jvm.functions.Function1": "invoke(kotlin.Any):kotlin.Any",
	"kotlin.jvm.functions.Function2": "invoke(kotlin.Any,kotlin.Any):kotlin.Any",
	"kotlin.coroutines.CoroutineContext": "get(kotlin.coroutines.CoroutineContext$Key):kotlin.coroutines.CoroutineContext$Element; plus(kotlin.coroutines.CoroutineContext):kotlin.coroutines.CoroutineContext; fold(kotlin.Any,kotlin.jvm.functions.Function2):kotlin.Any",
	"kotlin.coroutines.CoroutineContext$Element": "key:kotlin.coroutines.CoroutineContext$Key",
	"kotlinx.coroutines.CoroutineScope": "coroutineContext:kotlin.coroutines.CoroutineContext; launch(kotlin.coroutines.CoroutineContext,kotlinx.coroutines.CoroutineStart,kotlin.jvm.functions.Function2):kotlinx.coroutines.Job; async(kotlin.coroutines.CoroutineContext,kotlinx.coroutines.CoroutineStart,kotlin.jvm.functions.Function2):kotlinx.coroutines.Deferred",
	"kotlinx.coroutines.CoroutineStart": "DEFAULT:kotlinx.coroutines.CoroutineStart; LAZY:kotlinx.coroutines.CoroutineStart",
	"kotlinx.coroutines.Job": "join():kotlin.Unit; isActive:kotlin.Boolean; children:kotlin.sequences.Sequence<kotlinx.coroutines.Job>; invokeOnCompletion(kotlin.jvm.functions.Function1):kotlinx.coroutines.DisposableHandle",
	"kotlinx.coroutines.DisposableHandle": "dispose():kotlin.Unit",
	"kotlinx.coroutines.Deferred": "await():kotlin.Any; getCompleted():kotlin.Any",
	"kotlinx.coroutines.CoroutineDispatcher": "dispatch(kotlin.coroutines.CoroutineContext,java.lang.Runnable):kotlin.Unit; limitedParallelism(kotlin.Int):kotlinx.coroutines.CoroutineDispatcher",
	"kotlinx.coroutines.Dispatchers": "IO:kotlinx.coroutines.CoroutineDispatcher; Default:kotlinx.coroutines.CoroutineDispatcher; Main:kotlinx.coroutines.MainCoroutineDispatcher",
	"kotlinx.coroutines.MainCoroutineDispatcher": "immediate:kotlinx.coroutines.MainCoroutineDispatcher",
	"kotlinx.coroutines.flow.Flow": "collect(kotlinx.coroutines.flow.FlowCollector):kotlin.Unit; map(kotlin.jvm.functions.Function2):kotlinx.coroutines.flow.Flow; onEach(kotlin.jvm.functions.Function2):kotlinx.coroutines.flow.Flow; stateIn(kotlinx.coroutines.CoroutineScope,kotlinx.coroutines.flow.SharingStarted,kotlin.Any):kotlinx.coroutines.flow.StateFlow; flowOn(kotlin.coroutines.CoroutineContext):kotlinx.coroutines.flow.Flow",
	"kotlinx.coroutines.flow.FlowCollector": "emit(kotlin.Any):kotlin.Unit",
	"kotlinx.coroutines.flow.SharingStarted": "Eagerly:kotlinx.coroutines.flow.SharingStarted; WhileSubscribed(kotlin.Long,kotlin.Long):kotlinx.coroutines.flow.SharingStarted",
	"kotlinx.coroutines.flow.StateFlow": "value:kotlin.Any",
	"kotlinx.coroutines.flow.SharedFlow": "replayCache:kotlin.collections.List",
	"kotlinx.coroutines.flow.MutableStateFlow": "compareAndSet(kotlin.Any,kotlin.Any):kotlin.Boolean; update(kotlin.jvm.functions.Function1):kotlin.Unit",
	"kotlinx.coroutines.flow.MutableSharedFlow": "tryEmit(kotlin.Any):kotlin.Boolean; subscriptionCount:kotlinx.coroutines.flow.StateFlow<kotlin.Int>",
	"kotlinx.coroutines.test.TestScope": "testScheduler:kotlinx.coroutines.test.TestCoroutineScheduler; backgroundScope:kotlinx.coroutines.CoroutineScope",
	"kotlinx.coroutines.test.TestCoroutineScheduler": "advanceUntilIdle():kotlin.Unit; runCurrent():kotlin.Unit; currentTime:kotlin.Long",
	"androidx.lifecycle.ViewModel": "onCleared():kotlin.Unit; addCloseable(java.lang.AutoCloseable):kotlin.Unit",
	"androidx.compose.ui.Modifier": "then(androidx.compose.ui.Modifier):androidx.compose.ui.Modifier; padding(androidx.compose.ui.unit.Dp):androidx.compose.ui.Modifier; fillMaxSize(kotlin.Float):androidx.compose.ui.Modifier",
	"androidx.compose.ui.unit.Dp": "value:kotlin.Float; plus(androidx.compose.ui.unit.Dp):androidx.compose.ui.unit.Dp",
	"androidx.compose.runtime.State": "value:kotlin.Any",
	"androidx.compose.runtime.MutableState": "component1():kotlin.Any; component2():kotlin.jvm.functions.Function1",
	"retrofit2.Retrofit": "create(java.lang.Class):java.lang.Object; baseUrl():okhttp3.HttpUrl; newBuilder():retrofit2.Retrofit$Builder",
	"retrofit2.Retrofit$Builder": "baseUrl(java.lang.String):retrofit2.Retrofit$Builder; client(okhttp3.OkHttpClient):retrofit2.Retrofit$Builder; addConverterFactory(retrofit2.Converter$Factory):retrofit2.Retrofit$Builder; build():retrofit2.Retrofit",
	"retrofit2.Converter$Factory": "responseBodyConverter(java.lang.reflect.Type,java.lang.annotation.Annotation[],retrofit2.Retrofit):retrofit2.Converter",
	"retrofit2.Converter": "convert(java.lang.Object):java.lang.Object!java.io.IOException",
	"retrofit2.Response": "body():java.lang.Object; code():int; isSuccessful():boolean; errorBody():okhttp3.ResponseBody; headers():okhttp3.Headers",
	"okhttp3.ResponseBody": "string():java.lang.String!java.io.IOException; contentType():okhttp3.MediaType; byteStream():java.io.InputStream",
	"okhttp3.Headers": "get(java.lang.String):java.lang.String; names():java.util.Set<java.lang.String>",
	"okhttp3.MediaType": "get(java.lang.String):okhttp3.MediaType; type():java.lang.String",
	"okhttp3.HttpUrl": "host():java.lang.String; encodedPath():java.lang.String",
	"okhttp3.OkHttpClient": "newCall(okhttp3.Request):okhttp3.Call; newBuilder():okhttp3.OkHttpClient$Builder",
	"okhttp3.OkHttpClient$Builder": "addInterceptor(okhttp3.Interceptor):okhttp3.OkHttpClient$Builder; connectTimeout(java.time.Duration):okhttp3.OkHttpClient$Builder; build():okhttp3.OkHttpClient",
	"okhttp3.Interceptor": "intercept(okhttp3.Interceptor$Chain):okhttp3.Response!java.io.IOException",
	"okhttp3.Interceptor$Chain": "request():okhttp3.Request; proceed(okhttp3.Request):okhttp3.Response!java.io.IOException",
	"okhttp3.Request": "url():okhttp3.HttpUrl; method():java.lang.String; header(java.lang.String):java.lang.String",
	"okhttp3.Response": "code():int; body():okhttp3.ResponseBody; request():okhttp3.Request",
	"okhttp3.Call": "execute():okhttp3.Response!java.io.IOException; enqueue(okhttp3.Callback):void; cancel():void",
	"okhttp3.Callback": "onResponse(okhttp3.Call,okhttp3.Response):void!java.io.IOException; onFailure(okhttp3.Call,java.io.IOException):void"
};
var OBJECT$1 = "java.lang.Object";
var ANY$1 = "kotlin.Any";
var interfaceOf = (...supertypes) => ["interface", supertypes];
var classOf = (...supertypes) => ["class", supertypes.length ? supertypes : [OBJECT$1]];
/** Shapes for types the walk reaches that the code doesn't refer to itself. */
var EXTRA_SHAPES = {
	"java.util.Iterator": interfaceOf(),
	"java.util.ListIterator": interfaceOf("java.util.Iterator"),
	"java.util.Spliterator": interfaceOf(),
	"java.util.Comparator": interfaceOf(),
	"java.util.stream.IntStream": interfaceOf("java.util.stream.BaseStream"),
	"java.util.stream.Collector": interfaceOf(),
	"java.util.stream.Collector$Characteristics": ["enum", ["java.lang.Enum"]],
	"java.util.function.BiFunction": interfaceOf(),
	"java.util.function.BiConsumer": interfaceOf(),
	"java.util.function.BinaryOperator": interfaceOf("java.util.function.BiFunction"),
	"java.util.function.UnaryOperator": interfaceOf("java.util.function.Function"),
	"java.util.function.IntFunction": interfaceOf(),
	"java.util.function.ToIntFunction": interfaceOf(),
	"java.util.concurrent.Callable": interfaceOf(),
	"java.util.concurrent.ExecutionException": classOf("java.lang.Exception"),
	"java.lang.Runnable": interfaceOf(),
	"java.lang.InterruptedException": classOf("java.lang.Exception"),
	"java.lang.NumberFormatException": classOf("java.lang.IllegalArgumentException"),
	"java.lang.IllegalAccessException": classOf("java.lang.ReflectiveOperationException"),
	"java.lang.ReflectiveOperationException": classOf("java.lang.Exception"),
	"java.lang.reflect.InvocationTargetException": classOf("java.lang.ReflectiveOperationException"),
	"java.lang.reflect.Type": interfaceOf(),
	"java.lang.Class": classOf(OBJECT$1, "java.lang.reflect.Type"),
	"java.lang.System": classOf(),
	"java.io.PrintStream": classOf("java.io.OutputStream", "java.lang.Appendable"),
	"java.io.InputStream": classOf(OBJECT$1, "java.io.Closeable"),
	"java.io.OutputStream": classOf(OBJECT$1, "java.io.Closeable"),
	"java.nio.file.Path": interfaceOf("java.lang.Comparable", "java.lang.Iterable"),
	"java.util.OptionalDouble": classOf(),
	"java.util.IntSummaryStatistics": classOf(),
	"java.time.ZoneId": classOf(OBJECT$1, "java.io.Serializable"),
	"java.time.ZonedDateTime": classOf(OBJECT$1, "java.time.temporal.Temporal"),
	"java.time.LocalDateTime": classOf(OBJECT$1, "java.time.temporal.Temporal"),
	"java.time.DayOfWeek": ["enum", ["java.lang.Enum"]],
	"java.time.temporal.TemporalUnit": interfaceOf(),
	"java.math.RoundingMode": ["enum", ["java.lang.Enum"]],
	"org.springframework.http.ResponseEntity$HeadersBuilder": interfaceOf(),
	"org.springframework.http.HttpHeaders": classOf(OBJECT$1, "java.io.Serializable"),
	"org.springframework.http.MediaType": classOf("org.springframework.util.MimeType"),
	"org.springframework.http.HttpStatus$Series": ["enum", ["java.lang.Enum"]],
	"org.springframework.http.HttpRequest": interfaceOf(),
	"org.springframework.http.client.ClientHttpResponse": interfaceOf("java.io.Closeable"),
	"org.springframework.web.client.RestClient": interfaceOf(),
	"org.springframework.web.client.RestClient$Builder": interfaceOf(),
	"org.springframework.web.client.RestClient$RequestHeadersUriSpec": interfaceOf("org.springframework.web.client.RestClient$RequestHeadersSpec"),
	"org.springframework.web.client.RestClient$RequestHeadersSpec": interfaceOf(),
	"org.springframework.web.client.RestClient$RequestBodyUriSpec": interfaceOf("org.springframework.web.client.RestClient$RequestBodySpec"),
	"org.springframework.web.client.RestClient$RequestBodySpec": interfaceOf("org.springframework.web.client.RestClient$RequestHeadersSpec"),
	"org.springframework.web.client.RestClient$ResponseSpec": interfaceOf(),
	"org.springframework.web.client.RestClient$ResponseSpec$ErrorHandler": interfaceOf(),
	"org.springframework.data.domain.Example": interfaceOf(),
	"org.springframework.data.domain.Sort": classOf(OBJECT$1, "org.springframework.data.util.Streamable"),
	"org.springframework.kafka.support.SendResult": classOf(),
	"org.apache.kafka.clients.producer.ProducerRecord": classOf(),
	"org.apache.kafka.common.header.Headers": interfaceOf("java.lang.Iterable"),
	"org.apache.kafka.common.header.Header": interfaceOf(),
	"com.fasterxml.jackson.databind.JsonNode": classOf("com.fasterxml.jackson.databind.JsonSerializable$Base", "java.lang.Iterable"),
	"com.fasterxml.jackson.databind.DeserializationFeature": ["enum", ["java.lang.Enum"]],
	"com.fasterxml.jackson.core.JsonProcessingException": classOf("java.io.IOException"),
	"io.micrometer.core.instrument.Timer": interfaceOf("io.micrometer.core.instrument.Meter"),
	"org.springframework.test.web.servlet.ResultActions": interfaceOf(),
	"org.springframework.test.web.servlet.ResultMatcher": interfaceOf(),
	"org.springframework.test.web.servlet.RequestBuilder": interfaceOf(),
	"org.springframework.test.web.servlet.MvcResult": interfaceOf(),
	"org.junit.jupiter.api.function.Executable": interfaceOf(),
	"org.assertj.core.api.ThrowableAssert$ThrowingCallable": interfaceOf(),
	"org.mockito.stubbing.OngoingStubbing": interfaceOf(),
	"org.mockito.stubbing.Answer": interfaceOf(),
	"org.mockito.invocation.InvocationOnMock": interfaceOf(),
	"org.mockito.verification.VerificationMode": interfaceOf(),
	"org.mockito.ArgumentMatcher": interfaceOf(),
	"kotlinx.coroutines.CoroutineScope": interfaceOf(),
	"kotlinx.coroutines.Deferred": interfaceOf("kotlinx.coroutines.Job"),
	"kotlinx.coroutines.DisposableHandle": interfaceOf(),
	"kotlinx.coroutines.CoroutineStart": ["enum", ["kotlin.Enum"]],
	"kotlinx.coroutines.flow.FlowCollector": interfaceOf(),
	"kotlinx.coroutines.flow.SharingStarted": interfaceOf(),
	"kotlin.coroutines.CoroutineContext": interfaceOf(),
	"kotlin.coroutines.CoroutineContext$Key": interfaceOf(),
	"kotlin.jvm.functions.Function2": interfaceOf("kotlin.Function"),
	"kotlin.sequences.Sequence": interfaceOf(),
	"kotlin.collections.Iterator": interfaceOf(),
	"okhttp3.Interceptor": interfaceOf(),
	"okhttp3.Interceptor$Chain": interfaceOf(),
	"okhttp3.Call": interfaceOf("java.lang.Cloneable"),
	"okhttp3.Callback": interfaceOf(),
	"retrofit2.Converter": interfaceOf()
};
/** Splits at commas that are not inside angle brackets. */
function splitTop(text) {
	const out = [];
	let depth = 0;
	let from = 0;
	for (let k = 0; k < text.length; k++) {
		const c = text[k];
		if (c === "<") depth++;
		else if (c === ">") depth--;
		else if (c === "," && depth === 0) {
			out.push(text.slice(from, k));
			from = k + 1;
		}
	}
	if (from < text.length) out.push(text.slice(from));
	return out.map((s) => s.trim()).filter(Boolean);
}
/** The fully qualified names in a piece of a signature. Primitives have no dot, so they drop out. */
function typesIn(text) {
	return text.match(/[A-Za-z_][\w]*(?:\.[\w$]+)+/g) ?? [];
}
/** Parses one member of the table. */
function parseMember(spec) {
	const open = spec.indexOf("(");
	const seen = /* @__PURE__ */ new Set();
	const signature = [];
	const add = (text) => {
		for (const t of typesIn(text)) if (!seen.has(t)) {
			seen.add(t);
			signature.push(t);
		}
	};
	if (open < 0) {
		const colon = spec.indexOf(":");
		add(spec.slice(colon + 1));
		return {
			kind: "type_field",
			name: spec.slice(0, colon),
			parameters: [],
			signature
		};
	}
	const close = spec.lastIndexOf(")");
	const inside = spec.slice(open + 1, close);
	const rest = spec.slice(close + 1);
	const bang = rest.indexOf("!");
	const returns = bang < 0 ? rest.slice(1) : rest.slice(1, bang);
	const throws = bang < 0 ? "" : rest.slice(bang + 1);
	const parameters = splitTop(inside).map((p) => p.replace(/<.*>/, ""));
	add(returns);
	add(inside);
	add(throws);
	return {
		kind: "type_method",
		name: spec.slice(0, open),
		parameters,
		signature
	};
}
var parsed = /* @__PURE__ */ new Map();
/** A library type's methods and fields, or none for one outside the table. */
function membersOf(type) {
	let out = parsed.get(type);
	if (!out) {
		const spec = MEMBERS[type];
		out = spec ? spec.split("; ").map(parseMember) : [];
		parsed.set(type, out);
	}
	return out;
}
/** The shape of a type the walk reaches that the code doesn't refer to, or a plain class. */
function reachedShape(type) {
	const known = EXTRA_SHAPES[type];
	if (known) return known;
	const kotlin = type.startsWith("kotlin.") || type.startsWith("kotlinx.") || type.startsWith("androidx.");
	if (type === OBJECT$1 || type === ANY$1) return ["class", []];
	return ["class", [kotlin ? ANY$1 : OBJECT$1]];
}
// src/source/synthetic-steps.ts
/** Where in a whole build each tool fails, as a share of its duration: inside its longest wait. */
var FAIL_POINT = {
	maven: .55,
	gradle: .52,
	npm: .3,
	python: .25,
	go: .7,
	none: .7
};
var SUBMODULES = [
	"api",
	"core",
	"service",
	"web",
	"client",
	"model",
	"batch",
	"common"
];
/** The modules of a Maven or Gradle build: one for a small repository, a reactor for a big one. */
function modulesFor(tool, name, size, random) {
	if (tool !== "maven" && tool !== "gradle") return [];
	const count = size < .9 ? 1 : Math.min(8, 1 + Math.round(size * 1.6 * random()));
	if (count <= 1) return [{
		name,
		dir: "",
		aggregator: false
	}];
	const base = name.split("-")[0];
	const shuffled = [...SUBMODULES];
	for (let k = shuffled.length - 1; k > 0; k--) {
		const j = Math.floor(random() * (k + 1));
		[shuffled[k], shuffled[j]] = [shuffled[j], shuffled[k]];
	}
	const modules = shuffled.slice(0, count).sort((a, b) => SUBMODULES.indexOf(a) - SUBMODULES.indexOf(b)).map((sub) => tool === "maven" ? {
		name: `${base}-${sub}`,
		dir: `${base}-${sub}`,
		aggregator: false
	} : {
		name: `:${sub}`,
		dir: sub,
		aggregator: false
	});
	modules.push({
		name,
		dir: "",
		aggregator: true
	});
	return modules;
}
/** Collects steps in any order, then numbers them in the order they start. */
var Drafts = class {
	list = [];
	add(parent, kind, name, started, ended, extra = {}) {
		const key = this.list.length;
		this.list.push({
			key,
			parent,
			depth: parent < 0 ? 0 : this.list[parent].depth + 1,
			kind,
			name,
			total: extra.total ?? null,
			totalAt: extra.totalAt ?? null,
			started: Math.round(started),
			ended: Math.round(Math.max(started, ended)),
			outcome: extra.outcome ?? "succeeded",
			skippable: extra.skippable ?? false
		});
		return key;
	}
	/** Ends the build at a failure: what is open fails, and what comes after never starts. */
	fail(at) {
		const t = Math.round(at);
		const dropped = /* @__PURE__ */ new Set();
		for (const d of this.list) {
			if (d.parent >= 0 && dropped.has(d.parent)) dropped.add(d.key);
			else if (d.started > t) {
				if (d.skippable) {
					d.started = t;
					d.ended = t;
					d.outcome = "skipped";
					d.total = null;
				} else dropped.add(d.key);
			} else if (d.ended >= t) {
				d.ended = t;
				d.outcome = "failed";
			}
			if (d.totalAt !== null && d.totalAt > d.ended) {
				d.total = null;
				d.totalAt = null;
			}
		}
		const kept = this.list.filter((d) => !dropped.has(d.key));
		const skipped = new Set(kept.filter((d) => d.outcome === "skipped").map((d) => d.key));
		this.list.length = 0;
		for (const d of kept) if (!(d.parent >= 0 && skipped.has(d.parent))) this.list.push(d);
	}
	finish() {
		const order = [...this.list].sort((a, b) => a.started - b.started || a.depth - b.depth || a.key - b.key);
		const index = /* @__PURE__ */ new Map();
		order.forEach((d, k) => {
			index.set(d.key, k);
		});
		return order.map((d, k) => ({
			index: k,
			parent: d.parent < 0 ? -1 : index.get(d.parent) ?? -1,
			kind: d.kind,
			name: d.name,
			total: d.total,
			totalAt: d.totalAt === null ? null : Math.round(d.totalAt),
			started: d.started,
			ended: d.ended,
			outcome: d.outcome
		}));
	}
};
/** Splits a span into parts by weight, one after another. */
function split(from, to, weights) {
	let sum = 0;
	for (const w of weights) sum += w;
	const out = [];
	let t = from;
	for (const w of weights) {
		const next = t + (to - from) * w / (sum || 1);
		out.push([t, next]);
		t = next;
	}
	return out;
}
/** The mojos a Maven module runs, given which optional plugins the build uses. */
function mojos(module, plugins) {
	if (module.aggregator) return [{
		name: "prebuild-maven:metadata (default-cli)",
		weight: 1
	}];
	const list = [];
	if (plugins.enforcer) list.push({
		name: "maven-enforcer-plugin:enforce (enforce-maven)",
		weight: .03
	});
	if (plugins.boot) list.push({
		name: "spring-boot-maven-plugin:build-info (default)",
		weight: .02
	});
	if (plugins.wro4j) list.push({
		name: "wro4j-maven-plugin:run (default)",
		weight: .4
	});
	if (plugins.jacoco) list.push({
		name: "jacoco-maven-plugin:prepare-agent (prepare-agent)",
		weight: .015
	});
	list.push({
		name: "maven-resources-plugin:resources (default-resources)",
		weight: .04
	}, {
		name: "maven-compiler-plugin:compile (default-compile)",
		weight: .38
	}, {
		name: "maven-resources-plugin:testResources (default-testResources)",
		weight: .02
	}, {
		name: "maven-compiler-plugin:testCompile (default-testCompile)",
		weight: .26
	}, {
		name: "prebuild-maven:metadata (default-cli)",
		weight: .06
	});
	return list;
}
/** The tasks a Gradle project runs, by name without the project's path. */
function gradleTasks(module, kotlin, boot) {
	if (module.aggregator) return [{
		name: "moderneMetadata",
		weight: .06
	}];
	const list = kotlin ? [
		{
			name: "compileKotlin",
			weight: .4
		},
		{
			name: "compileJava",
			weight: .01
		},
		{
			name: "processResources",
			weight: .04
		},
		{
			name: "classes",
			weight: .005
		},
		{
			name: "compileTestKotlin",
			weight: .25
		},
		{
			name: "compileTestJava",
			weight: .01
		},
		{
			name: "processTestResources",
			weight: .02
		},
		{
			name: "testClasses",
			weight: .005
		}
	] : [
		{
			name: "compileJava",
			weight: .34
		},
		{
			name: "processResources",
			weight: .04
		},
		{
			name: "classes",
			weight: .005
		}
	];
	if (boot && !kotlin) list.push({
		name: "resolveMainClassName",
		weight: .01
	}, {
		name: "processAot",
		weight: .12
	}, {
		name: "compileAotJava",
		weight: .08
	});
	if (!kotlin) list.push({
		name: "compileTestJava",
		weight: .22
	}, {
		name: "processTestResources",
		weight: .02
	}, {
		name: "testClasses",
		weight: .005
	});
	list.push({
		name: "moderneMetadata",
		weight: .06
	});
	return list;
}
/** A task's full name: the project's path, then the task. */
function taskPath(module, task) {
	return module.aggregator || module.dir === "" ? `:${task}` : `${module.name}:${task}`;
}
/**
* The phases that parse a JVM build's source sets: each set's main sources with the library
* fact tables built partway, then its tests. Returns the parsing windows.
*/
function sourceSets(d, build, modules, from, to, random) {
	const sets = modules.filter((m) => !m.aggregator).slice(0, 3);
	const single = sets.length <= 1;
	const weights = [];
	for (let k = 0; k < sets.length; k++) weights.push(1, .45);
	const spans = split(from, to, weights);
	const windows = [];
	sets.forEach((m, k) => {
		const prefix = single ? "" : `${m.dir}/`;
		const [a, b] = spans[2 * k];
		const main = `Parsing source set ${prefix}main`;
		if (random() < .75) {
			const [p1, facts, p2] = split(a, b, [
				.55,
				.15,
				.3
			]);
			d.add(build, "phase", main, p1[0], p1[1]);
			d.add(build, "phase", "Building library fact tables", facts[0], facts[1]);
			d.add(build, "phase", main, p2[0], p2[1]);
			windows.push(p1, p2);
		} else {
			d.add(build, "phase", main, a, b);
			windows.push([a, b]);
		}
		const [c, e] = spans[2 * k + 1];
		d.add(build, "phase", `Parsing source set ${prefix}test`, c, e);
		windows.push([c, e]);
	});
	return windows;
}
/** The Resources build step: it starts early, waits, and parses the other files at the end. */
function resources(d, start, parseFrom, parseTo, end) {
	const build = d.add(-1, "build", "Resources", start, end);
	d.add(build, "phase", "Running resources prebuild", start, start);
	d.add(build, "phase", "Parsing", parseFrom, parseTo);
	return [[parseFrom, parseTo]];
}
function mavenPlan(input, d) {
	const { start: s, duration: D, random, modules } = input;
	const T = (f) => s + f * D;
	const build = d.add(-1, "build", "Maven", T(0), T(.955));
	d.add(build, "phase", "Running Maven prebuild", T(0), T(.004));
	d.add(build, "phase", "Checking for a compatible version of Java", T(.004), T(.03));
	d.add(build, "phase", "Installing Maven prebuild plugin", T(.03), T(.04));
	d.add(build, "phase", "Running Maven help:effective-pom", T(.04), T(.17));
	const toolFrom = T(.17);
	const toolTo = T(.74);
	const first = toolFrom + (toolTo - toolFrom) * .12;
	const tool = d.add(build, "phase", "Running Maven", toolFrom, toolTo, {
		total: modules.length,
		totalAt: first
	});
	const plugins = {
		enforcer: random() < .4,
		boot: random() < .45,
		jacoco: random() < .35,
		wro4j: false
	};
	const heavy = Math.floor(random() * modules.length);
	const weights = modules.map((m, k) => m.aggregator ? .04 : (.6 + random()) * (k === heavy ? 2.4 : 1));
	const spans = split(first, toolTo - (toolTo - toolFrom) * .01, weights);
	modules.forEach((m, k) => {
		const [a, b] = spans[k];
		const module = d.add(tool, "module", m.name, a, b, { skippable: true });
		const list = mojos(m, {
			...plugins,
			wro4j: !m.aggregator && m.name.endsWith("web") && random() < .6
		});
		const parts = split(a + (b - a) * .08, b, list.map((x) => x.weight * (.7 + .6 * random())));
		list.forEach((mojo, j) => {
			d.add(module, "task", mojo.name, parts[j][0], parts[j][1]);
		});
	});
	d.add(build, "phase", "Resolving Maven dependencies", T(.74), T(.79));
	d.add(build, "phase", "Parsing", T(.792), T(.795));
	return {
		steps: [],
		code: sourceSets(d, build, modules, T(.795), T(.955), random),
		resources: resources(d, T(.79), T(.962), T(.995), T(.998))
	};
}
function gradlePlan(input, d) {
	const { start: s, duration: D, random, modules, name, kotlin } = input;
	const T = (f) => s + f * D;
	const build = d.add(-1, "build", "Gradle", T(0), T(.955));
	d.add(build, "phase", `Looking for Gradle subprojects in ${name}`, T(0), T(.13));
	d.add(build, "phase", "Running Gradle prebuild", T(.13), T(.131));
	d.add(build, "phase", "Checking for a compatible version of Java", T(.131), T(.16));
	const toolFrom = T(.16);
	const toolTo = T(.76);
	const graph = toolFrom + (toolTo - toolFrom) * .28;
	const tool = d.add(build, "phase", "Running Gradle", toolFrom, toolTo, {
		total: modules.length,
		totalAt: graph
	});
	const boot = random() < .45;
	const warm = random() < .4;
	const jobs = modules.map((m) => {
		const tasks = gradleTasks(m, kotlin, boot).map((task) => {
			const skipped = task.name !== "moderneMetadata" && (random() < (warm ? .85 : .12) || kotlin && task.name === "compileJava" || kotlin && task.name === "compileTestJava");
			return {
				name: taskPath(m, task.name),
				weight: task.weight * (skipped ? .05 : .7 + .6 * random()),
				skipped
			};
		});
		let work = 0;
		for (const t of tasks) work += t.weight;
		return {
			module: m,
			tasks,
			work
		};
	});
	const workers = new Float64Array(Math.min(4, Math.max(1, jobs.length)));
	const placed = [];
	for (const job of jobs.filter((j) => !j.module.aggregator)) {
		let w = 0;
		for (let k = 1; k < workers.length; k++) if (workers[k] < workers[w]) w = k;
		const from = workers[w];
		workers[w] += job.work;
		placed.push({
			job,
			from,
			to: workers[w]
		});
	}
	for (const job of jobs.filter((j) => j.module.aggregator)) {
		let last = 0;
		for (const p of placed) last = Math.max(last, p.to);
		placed.push({
			job,
			from: last,
			to: last + job.work
		});
	}
	let span = 0;
	for (const p of placed) span = Math.max(span, p.to);
	const room = toolTo - (toolTo - toolFrom) * .02 - graph;
	const at = (x) => graph + room * x / (span || 1);
	for (const { job, from, to } of placed) {
		const a = at(from);
		const b = at(to);
		const module = d.add(tool, "module", job.module.name, a, b, {
			total: job.tasks.length,
			totalAt: a
		});
		const parts = split(a, b, job.tasks.map((t) => t.weight));
		job.tasks.forEach((task, j) => {
			d.add(module, "task", task.name, parts[j][0], parts[j][1], { outcome: task.skipped ? "skipped" : "succeeded" });
		});
	}
	d.add(build, "phase", "Parsing", T(.762), T(.765));
	return {
		steps: [],
		code: sourceSets(d, build, modules, T(.765), T(.955), random),
		resources: resources(d, T(.77), T(.962), T(.995), T(.998))
	};
}
function npmPlan(input, d) {
	const { start: s, duration: D } = input;
	const T = (f) => s + f * D;
	const build = d.add(-1, "build", "JavaScript", T(0), T(.965));
	d.add(build, "phase", "Running JavaScript prebuild", T(0), T(.006));
	d.add(build, "phase", "Parsing", T(.008), T(.009));
	d.add(build, "phase", "Processing JavaScript project: .", T(.009), T(.015));
	d.add(build, "phase", "Installing JavaScript dependencies with npm", T(.015), T(.43));
	d.add(build, "phase", "Adding missing @types packages", T(.43), T(.52));
	d.add(build, "phase", "Parsing JavaScript project: .", T(.52), T(.8));
	d.add(build, "phase", "Building type tables for JavaScript project: .", T(.8), T(.965));
	const other = resources(d, T(.012), T(.968), T(.995), T(.998));
	return {
		steps: [],
		code: [[T(.52), T(.8)]],
		resources: other
	};
}
function pythonPlan(input, d) {
	const { start: s, duration: D } = input;
	const T = (f) => s + f * D;
	const build = d.add(-1, "build", "Python", T(0), T(.96));
	d.add(build, "phase", "Running Python prebuild", T(0), T(.04));
	d.add(build, "phase", "Parsing", T(.042), T(.043));
	d.add(build, "phase", "Processing Python project: .", T(.043), T(.05));
	d.add(build, "phase", "Provisioning Python dependencies for .", T(.05), T(.38));
	d.add(build, "phase", "Parsing Python project: .", T(.38), T(.96));
	const other = resources(d, T(.045), T(.965), T(.995), T(.998));
	return {
		steps: [],
		code: [[T(.38), T(.96)]],
		resources: other
	};
}
function goPlan(input, d) {
	const { start: s, duration: D } = input;
	const T = (f) => s + f * D;
	const build = d.add(-1, "build", "Go", T(0), T(.94));
	d.add(build, "phase", "Running Go prebuild", T(0), T(.03));
	d.add(build, "phase", "Parsing", T(.035), T(.04));
	d.add(build, "phase", "Parsing Go project: .", T(.04), T(.94));
	const other = resources(d, T(.032), T(.95), T(.995), T(.998));
	return {
		steps: [],
		code: [[T(.04), T(.94)]],
		resources: other
	};
}
function resourcesPlan(input, d) {
	const { start: s, duration: D } = input;
	const T = (f) => s + f * D;
	return {
		steps: [],
		code: [],
		resources: resources(d, T(0), T(.06), T(.99), T(.995))
	};
}
/**
* A made-up build's steps, with the time split of a real one: Maven and Gradle spend most of
* it listing projects and running their modules' mojos or tasks, then parse in a short burst.
* npm installs dependencies and builds type tables. Python provisions its dependencies. A
* build that fails ends in its longest wait, and what was open then fails with it.
*/
function planSteps(input) {
	const d = new Drafts();
	const plan = input.tool === "maven" ? mavenPlan(input, d) : input.tool === "gradle" ? gradlePlan(input, d) : input.tool === "npm" ? npmPlan(input, d) : input.tool === "python" ? pythonPlan(input, d) : input.tool === "go" ? goPlan(input, d) : resourcesPlan(input, d);
	if (input.failAt !== null) d.fail(input.failAt);
	plan.steps = d.finish();
	return plan;
}
// src/source/synthetic-types.ts
/**
* The types a made-up Java or Kotlin repository's code refers to: the JDK, Spring, Jakarta,
* Jackson, SLF4J, JUnit and Mockito for Java, and Kotlin's own, coroutines, AndroidX, Retrofit
* and JUnit for Kotlin. Each type has its kind and its direct supertypes, so a build can walk up
* the hierarchy as type attribution does.
*/
var ANNOTATION = "java.lang.annotation.Annotation";
var OBJECT = "java.lang.Object";
var ANY = "kotlin.Any";
var annotation = () => ["annotation", [ANNOTATION]];
var plain = () => ["class", [OBJECT]];
var SHAPES = {
	"java.lang.Object": ["class", []],
	"java.lang.String": ["class", [
		OBJECT,
		"java.io.Serializable",
		"java.lang.Comparable",
		"java.lang.CharSequence",
		"java.lang.constant.Constable"
	]],
	"java.io.Serializable": ["interface", []],
	"java.lang.Comparable": ["interface", []],
	"java.lang.CharSequence": ["interface", []],
	"java.lang.constant.Constable": ["interface", []],
	"java.lang.Number": ["class", [OBJECT, "java.io.Serializable"]],
	"java.lang.Integer": ["class", [
		"java.lang.Number",
		"java.lang.Comparable",
		"java.lang.constant.Constable"
	]],
	"java.lang.Long": ["class", [
		"java.lang.Number",
		"java.lang.Comparable",
		"java.lang.constant.Constable"
	]],
	"java.lang.Boolean": ["class", [
		OBJECT,
		"java.io.Serializable",
		"java.lang.Comparable"
	]],
	"java.lang.Throwable": ["class", [OBJECT, "java.io.Serializable"]],
	"java.lang.Exception": ["class", ["java.lang.Throwable"]],
	"java.lang.RuntimeException": ["class", ["java.lang.Exception"]],
	"java.lang.IllegalArgumentException": ["class", ["java.lang.RuntimeException"]],
	"java.lang.IllegalStateException": ["class", ["java.lang.RuntimeException"]],
	"java.lang.annotation.Annotation": ["interface", []],
	"java.lang.Override": annotation(),
	"java.lang.Iterable": ["interface", []],
	"java.lang.AutoCloseable": ["interface", []],
	"java.lang.Cloneable": ["interface", []],
	"java.lang.Enum": ["class", [
		OBJECT,
		"java.lang.Comparable",
		"java.io.Serializable"
	]],
	"java.lang.Record": plain(),
	"java.lang.Math": plain(),
	"java.lang.StringBuilder": ["class", ["java.lang.AbstractStringBuilder", "java.lang.CharSequence"]],
	"java.lang.AbstractStringBuilder": ["class", [
		OBJECT,
		"java.lang.Appendable",
		"java.lang.CharSequence"
	]],
	"java.lang.Appendable": ["interface", []],
	"java.util.Collection": ["interface", ["java.lang.Iterable"]],
	"java.util.SequencedCollection": ["interface", ["java.util.Collection"]],
	"java.util.List": ["interface", ["java.util.SequencedCollection"]],
	"java.util.Set": ["interface", ["java.util.Collection"]],
	"java.util.AbstractCollection": ["class", [OBJECT, "java.util.Collection"]],
	"java.util.AbstractList": ["class", ["java.util.AbstractCollection", "java.util.List"]],
	"java.util.AbstractSet": ["class", ["java.util.AbstractCollection", "java.util.Set"]],
	"java.util.ArrayList": ["class", [
		"java.util.AbstractList",
		"java.util.List",
		"java.util.RandomAccess",
		"java.lang.Cloneable",
		"java.io.Serializable"
	]],
	"java.util.HashSet": ["class", [
		"java.util.AbstractSet",
		"java.util.Set",
		"java.lang.Cloneable",
		"java.io.Serializable"
	]],
	"java.util.RandomAccess": ["interface", []],
	"java.util.Map": ["interface", []],
	"java.util.Map$Entry": ["interface", []],
	"java.util.AbstractMap": ["class", [OBJECT, "java.util.Map"]],
	"java.util.HashMap": ["class", [
		"java.util.AbstractMap",
		"java.util.Map",
		"java.lang.Cloneable",
		"java.io.Serializable"
	]],
	"java.util.Optional": plain(),
	"java.util.Objects": plain(),
	"java.util.Collections": plain(),
	"java.util.Arrays": plain(),
	"java.util.UUID": ["class", [
		OBJECT,
		"java.io.Serializable",
		"java.lang.Comparable"
	]],
	"java.util.EventListener": ["interface", []],
	"java.util.function.Function": ["interface", []],
	"java.util.function.Supplier": ["interface", []],
	"java.util.function.Consumer": ["interface", []],
	"java.util.function.Predicate": ["interface", []],
	"java.util.stream.BaseStream": ["interface", ["java.lang.AutoCloseable"]],
	"java.util.stream.Stream": ["interface", ["java.util.stream.BaseStream"]],
	"java.util.stream.Collectors": plain(),
	"java.util.concurrent.Future": ["interface", []],
	"java.util.concurrent.CompletionStage": ["interface", []],
	"java.util.concurrent.CompletableFuture": ["class", [
		OBJECT,
		"java.util.concurrent.Future",
		"java.util.concurrent.CompletionStage"
	]],
	"java.util.concurrent.ConcurrentMap": ["interface", ["java.util.Map"]],
	"java.util.concurrent.ConcurrentHashMap": ["class", ["java.util.AbstractMap", "java.util.concurrent.ConcurrentMap"]],
	"java.util.concurrent.TimeUnit": ["enum", ["java.lang.Enum"]],
	"java.util.concurrent.Executor": ["interface", []],
	"java.util.concurrent.ExecutorService": ["interface", ["java.util.concurrent.Executor", "java.lang.AutoCloseable"]],
	"java.time.temporal.TemporalAccessor": ["interface", []],
	"java.time.temporal.Temporal": ["interface", ["java.time.temporal.TemporalAccessor"]],
	"java.time.temporal.TemporalAdjuster": ["interface", []],
	"java.time.temporal.TemporalAmount": ["interface", []],
	"java.time.Instant": ["class", [
		OBJECT,
		"java.time.temporal.Temporal",
		"java.time.temporal.TemporalAdjuster",
		"java.lang.Comparable",
		"java.io.Serializable"
	]],
	"java.time.Duration": ["class", [
		OBJECT,
		"java.time.temporal.TemporalAmount",
		"java.lang.Comparable",
		"java.io.Serializable"
	]],
	"java.time.chrono.ChronoLocalDate": ["interface", ["java.time.temporal.Temporal", "java.lang.Comparable"]],
	"java.time.LocalDate": ["class", [
		OBJECT,
		"java.time.chrono.ChronoLocalDate",
		"java.io.Serializable"
	]],
	"java.time.InstantSource": ["interface", []],
	"java.time.Clock": ["class", [OBJECT, "java.time.InstantSource"]],
	"java.math.BigDecimal": ["class", ["java.lang.Number", "java.lang.Comparable"]],
	"java.io.IOException": ["class", ["java.lang.Exception"]],
	"java.io.Closeable": ["interface", ["java.lang.AutoCloseable"]],
	"java.io.InputStream": ["class", [OBJECT, "java.io.Closeable"]],
	"org.slf4j.Logger": ["interface", []],
	"org.slf4j.LoggerFactory": plain(),
	"org.springframework.stereotype.Component": annotation(),
	"org.springframework.stereotype.Service": annotation(),
	"org.springframework.stereotype.Repository": annotation(),
	"org.springframework.beans.factory.annotation.Autowired": annotation(),
	"org.springframework.beans.factory.annotation.Value": annotation(),
	"org.springframework.web.bind.annotation.RestController": annotation(),
	"org.springframework.web.bind.annotation.RequestMapping": annotation(),
	"org.springframework.web.bind.annotation.GetMapping": annotation(),
	"org.springframework.web.bind.annotation.PostMapping": annotation(),
	"org.springframework.web.bind.annotation.PathVariable": annotation(),
	"org.springframework.web.bind.annotation.RequestBody": annotation(),
	"org.springframework.web.bind.annotation.RequestParam": annotation(),
	"org.springframework.http.HttpEntity": plain(),
	"org.springframework.http.ResponseEntity": ["class", ["org.springframework.http.HttpEntity"]],
	"org.springframework.http.ResponseEntity$HeadersBuilder": ["interface", []],
	"org.springframework.http.ResponseEntity$BodyBuilder": ["interface", ["org.springframework.http.ResponseEntity$HeadersBuilder"]],
	"org.springframework.http.HttpStatusCode": ["interface", ["java.io.Serializable"]],
	"org.springframework.http.HttpStatus": ["enum", ["java.lang.Enum", "org.springframework.http.HttpStatusCode"]],
	"org.springframework.data.repository.Repository": ["interface", []],
	"org.springframework.data.repository.CrudRepository": ["interface", ["org.springframework.data.repository.Repository"]],
	"org.springframework.data.repository.PagingAndSortingRepository": ["interface", ["org.springframework.data.repository.Repository"]],
	"org.springframework.data.jpa.repository.JpaRepository": ["interface", ["org.springframework.data.repository.CrudRepository", "org.springframework.data.repository.PagingAndSortingRepository"]],
	"org.springframework.data.domain.Pageable": ["interface", []],
	"org.springframework.data.util.Streamable": ["interface", ["java.lang.Iterable", "java.util.function.Supplier"]],
	"org.springframework.data.domain.Slice": ["interface", ["org.springframework.data.util.Streamable"]],
	"org.springframework.data.domain.Page": ["interface", ["org.springframework.data.domain.Slice"]],
	"org.springframework.transaction.annotation.Transactional": annotation(),
	"org.springframework.context.annotation.Configuration": annotation(),
	"org.springframework.context.annotation.Bean": annotation(),
	"org.springframework.boot.context.properties.ConfigurationProperties": annotation(),
	"org.springframework.kafka.annotation.KafkaListener": annotation(),
	"org.springframework.kafka.core.KafkaOperations": ["interface", []],
	"org.springframework.kafka.core.KafkaTemplate": ["class", [OBJECT, "org.springframework.kafka.core.KafkaOperations"]],
	"org.springframework.web.client.RestClient": ["interface", []],
	"org.springframework.boot.test.context.SpringBootTest": annotation(),
	"org.springframework.test.web.servlet.MockMvc": plain(),
	"jakarta.persistence.Entity": annotation(),
	"jakarta.persistence.Table": annotation(),
	"jakarta.persistence.Id": annotation(),
	"jakarta.persistence.GeneratedValue": annotation(),
	"jakarta.persistence.Column": annotation(),
	"jakarta.validation.Valid": annotation(),
	"jakarta.validation.constraints.NotNull": annotation(),
	"jakarta.validation.constraints.NotBlank": annotation(),
	"com.fasterxml.jackson.annotation.JsonProperty": annotation(),
	"com.fasterxml.jackson.annotation.JsonIgnore": annotation(),
	"com.fasterxml.jackson.core.Versioned": ["interface", []],
	"com.fasterxml.jackson.core.TreeCodec": plain(),
	"com.fasterxml.jackson.core.ObjectCodec": ["class", ["com.fasterxml.jackson.core.TreeCodec", "com.fasterxml.jackson.core.Versioned"]],
	"com.fasterxml.jackson.databind.ObjectMapper": ["class", [
		"com.fasterxml.jackson.core.ObjectCodec",
		"com.fasterxml.jackson.core.Versioned",
		"java.io.Serializable"
	]],
	"io.micrometer.core.instrument.Meter": ["interface", []],
	"io.micrometer.core.instrument.Counter": ["interface", ["io.micrometer.core.instrument.Meter"]],
	"io.micrometer.core.instrument.MeterRegistry": plain(),
	"org.junit.jupiter.api.Test": annotation(),
	"org.junit.jupiter.api.BeforeEach": annotation(),
	"org.junit.jupiter.api.DisplayName": annotation(),
	"org.junit.jupiter.api.Nested": annotation(),
	"org.junit.jupiter.api.Assertions": plain(),
	"org.junit.jupiter.api.extension.ExtendWith": annotation(),
	"org.junit.jupiter.api.extension.Extension": ["interface", []],
	"org.junit.jupiter.api.extension.BeforeEachCallback": ["interface", ["org.junit.jupiter.api.extension.Extension"]],
	"org.junit.jupiter.api.extension.ParameterResolver": ["interface", ["org.junit.jupiter.api.extension.Extension"]],
	"org.mockito.junit.jupiter.MockitoExtension": ["class", [
		OBJECT,
		"org.junit.jupiter.api.extension.BeforeEachCallback",
		"org.junit.jupiter.api.extension.ParameterResolver"
	]],
	"org.mockito.ArgumentMatchers": plain(),
	"org.mockito.Mockito": ["class", ["org.mockito.ArgumentMatchers"]],
	"org.mockito.Mock": annotation(),
	"org.mockito.InjectMocks": annotation(),
	"org.assertj.core.api.Assertions": plain(),
	"kotlin.Any": ["class", []],
	"kotlin.Annotation": ["interface", []],
	"kotlin.Comparable": ["interface", []],
	"kotlin.CharSequence": ["interface", []],
	"kotlin.String": ["class", [
		ANY,
		"kotlin.Comparable",
		"kotlin.CharSequence"
	]],
	"kotlin.Number": ["class", [ANY]],
	"kotlin.Int": ["class", ["kotlin.Number", "kotlin.Comparable"]],
	"kotlin.Long": ["class", ["kotlin.Number", "kotlin.Comparable"]],
	"kotlin.Boolean": ["class", [ANY, "kotlin.Comparable"]],
	"kotlin.Unit": ["object", [ANY]],
	"kotlin.Enum": ["class", [ANY, "kotlin.Comparable"]],
	"kotlin.Result": ["class", [ANY]],
	"kotlin.Throwable": ["class", [ANY]],
	"kotlin.Exception": ["class", ["kotlin.Throwable"]],
	"kotlin.RuntimeException": ["class", ["kotlin.Exception"]],
	"kotlin.IllegalStateException": ["class", ["kotlin.RuntimeException"]],
	"kotlin.Function": ["interface", []],
	"kotlin.jvm.functions.Function1": ["interface", ["kotlin.Function"]],
	"kotlin.collections.Iterable": ["interface", []],
	"kotlin.collections.Collection": ["interface", ["kotlin.collections.Iterable"]],
	"kotlin.collections.List": ["interface", ["kotlin.collections.Collection"]],
	"kotlin.collections.MutableIterable": ["interface", ["kotlin.collections.Iterable"]],
	"kotlin.collections.MutableCollection": ["interface", ["kotlin.collections.Collection", "kotlin.collections.MutableIterable"]],
	"kotlin.collections.MutableList": ["interface", ["kotlin.collections.List", "kotlin.collections.MutableCollection"]],
	"kotlin.collections.Map": ["interface", []],
	"kotlin.collections.Map$Entry": ["interface", []],
	"kotlin.coroutines.CoroutineContext": ["interface", []],
	"kotlin.coroutines.CoroutineContext$Element": ["interface", ["kotlin.coroutines.CoroutineContext"]],
	"kotlin.coroutines.ContinuationInterceptor": ["interface", ["kotlin.coroutines.CoroutineContext$Element"]],
	"kotlin.coroutines.AbstractCoroutineContextElement": ["class", [ANY, "kotlin.coroutines.CoroutineContext$Element"]],
	"kotlinx.coroutines.CoroutineDispatcher": ["class", ["kotlin.coroutines.AbstractCoroutineContextElement", "kotlin.coroutines.ContinuationInterceptor"]],
	"kotlinx.coroutines.CoroutineScope": ["interface", []],
	"kotlinx.coroutines.Dispatchers": ["object", [ANY]],
	"kotlinx.coroutines.Job": ["interface", ["kotlin.coroutines.CoroutineContext$Element"]],
	"kotlinx.coroutines.flow.Flow": ["interface", []],
	"kotlinx.coroutines.flow.FlowCollector": ["interface", []],
	"kotlinx.coroutines.flow.SharedFlow": ["interface", ["kotlinx.coroutines.flow.Flow"]],
	"kotlinx.coroutines.flow.StateFlow": ["interface", ["kotlinx.coroutines.flow.SharedFlow"]],
	"kotlinx.coroutines.flow.MutableSharedFlow": ["interface", ["kotlinx.coroutines.flow.SharedFlow", "kotlinx.coroutines.flow.FlowCollector"]],
	"kotlinx.coroutines.flow.MutableStateFlow": ["interface", ["kotlinx.coroutines.flow.StateFlow", "kotlinx.coroutines.flow.MutableSharedFlow"]],
	"kotlinx.coroutines.test.TestScope": ["interface", ["kotlinx.coroutines.CoroutineScope"]],
	"android.content.Context": plain(),
	"android.content.ContextWrapper": ["class", ["android.content.Context"]],
	"android.view.ContextThemeWrapper": ["class", ["android.content.ContextWrapper"]],
	"android.app.Activity": ["class", ["android.view.ContextThemeWrapper"]],
	"androidx.core.app.ComponentActivity": ["class", ["android.app.Activity"]],
	"androidx.lifecycle.LifecycleOwner": ["interface", []],
	"androidx.activity.ComponentActivity": ["class", ["androidx.core.app.ComponentActivity", "androidx.lifecycle.LifecycleOwner"]],
	"androidx.lifecycle.ViewModel": ["class", [ANY]],
	"androidx.compose.runtime.Composable": ["annotation", ["kotlin.Annotation"]],
	"androidx.compose.runtime.State": ["interface", []],
	"androidx.compose.runtime.MutableState": ["interface", ["androidx.compose.runtime.State"]],
	"androidx.compose.ui.Modifier": ["interface", []],
	"javax.inject.Inject": annotation(),
	"javax.inject.Singleton": annotation(),
	"dagger.hilt.android.lifecycle.HiltViewModel": annotation(),
	"retrofit2.Retrofit": plain(),
	"retrofit2.Response": plain(),
	"retrofit2.http.GET": annotation(),
	"retrofit2.http.POST": annotation(),
	"retrofit2.http.Path": annotation(),
	"retrofit2.http.Body": annotation(),
	"okhttp3.Call$Factory": ["interface", []],
	"okhttp3.OkHttpClient": ["class", [OBJECT, "okhttp3.Call$Factory"]],
	"org.junit.Test": annotation(),
	"org.junit.Before": annotation(),
	"org.junit.Assert": plain(),
	"io.mockk.impl.annotations.MockK": annotation()
};
/** What any file of the language may refer to. */
var CORE = {
	Java: [
		["java.lang.String", .85],
		["java.lang.Object", .45],
		["java.lang.Override", .35],
		["java.util.List", .45],
		["java.util.Optional", .3],
		["java.util.Map", .25],
		["java.util.UUID", .22],
		["java.time.Instant", .2],
		["java.util.stream.Stream", .2],
		["java.util.stream.Collectors", .2],
		["java.util.Objects", .15],
		["java.lang.Long", .18],
		["java.lang.Integer", .15],
		["java.lang.Boolean", .1],
		["org.slf4j.Logger", .3],
		["org.slf4j.LoggerFactory", .3],
		["java.util.ArrayList", .15],
		["java.util.HashMap", .1],
		["java.util.Set", .1],
		["java.util.HashSet", .05],
		["java.util.Map$Entry", .05],
		["java.util.Collections", .05],
		["java.util.Arrays", .05],
		["java.util.function.Function", .1],
		["java.util.function.Supplier", .05],
		["java.util.function.Consumer", .05],
		["java.time.Duration", .08],
		["java.time.LocalDate", .05],
		["java.time.Clock", .04],
		["java.lang.IllegalArgumentException", .12],
		["java.lang.IllegalStateException", .1],
		["java.lang.RuntimeException", .05],
		["java.math.BigDecimal", .05],
		["java.lang.StringBuilder", .05],
		["java.lang.Math", .04],
		["java.io.IOException", .04],
		["java.util.concurrent.ConcurrentHashMap", .03],
		["com.fasterxml.jackson.databind.ObjectMapper", .06],
		["io.micrometer.core.instrument.MeterRegistry", .04],
		["io.micrometer.core.instrument.Counter", .03]
	],
	Kotlin: [
		["kotlin.String", .8],
		["kotlin.Unit", .4],
		["kotlin.Any", .3],
		["kotlin.Int", .3],
		["kotlin.Boolean", .25],
		["kotlin.Long", .2],
		["kotlin.collections.List", .45],
		["kotlin.collections.Map", .15],
		["kotlin.collections.MutableList", .1],
		["kotlin.collections.Map$Entry", .03],
		["kotlin.Result", .08],
		["kotlin.jvm.functions.Function1", .15],
		["kotlin.IllegalStateException", .05],
		["kotlinx.coroutines.flow.Flow", .35],
		["kotlinx.coroutines.flow.StateFlow", .2],
		["kotlinx.coroutines.flow.MutableStateFlow", .2],
		["kotlinx.coroutines.CoroutineScope", .15],
		["kotlinx.coroutines.Dispatchers", .15],
		["kotlinx.coroutines.CoroutineDispatcher", .05],
		["kotlinx.coroutines.Job", .05],
		["javax.inject.Inject", .4],
		["java.util.UUID", .1],
		["java.time.Instant", .08],
		["retrofit2.Response", .05]
	]
};
/** What a class of each role refers to, by the suffix of its name, and by its package. */
var ROLES = {
	Java: {
		Controller: [
			["org.springframework.web.bind.annotation.RestController", .95],
			["org.springframework.web.bind.annotation.RequestMapping", .8],
			["org.springframework.web.bind.annotation.GetMapping", .85],
			["org.springframework.web.bind.annotation.PostMapping", .6],
			["org.springframework.web.bind.annotation.PathVariable", .7],
			["org.springframework.web.bind.annotation.RequestBody", .5],
			["org.springframework.web.bind.annotation.RequestParam", .3],
			["org.springframework.http.ResponseEntity", .7],
			["org.springframework.http.ResponseEntity$BodyBuilder", .2],
			["org.springframework.http.HttpStatus", .4],
			["jakarta.validation.Valid", .4]
		],
		Service: [
			["org.springframework.stereotype.Service", .9],
			["org.springframework.transaction.annotation.Transactional", .5],
			["org.springframework.beans.factory.annotation.Autowired", .15],
			["org.springframework.data.domain.Pageable", .1]
		],
		Repository: [
			["org.springframework.stereotype.Repository", .4],
			["org.springframework.data.jpa.repository.JpaRepository", .4],
			["org.springframework.data.domain.Pageable", .2],
			["org.springframework.data.domain.Page", .2]
		],
		Mapper: [
			["org.springframework.stereotype.Component", .7],
			["java.util.function.Function", .5],
			["java.util.stream.Collectors", .4]
		],
		Validator: [
			["org.springframework.stereotype.Component", .6],
			["java.util.function.Predicate", .4],
			["java.lang.IllegalArgumentException", .5],
			["jakarta.validation.constraints.NotNull", .3]
		],
		Client: [
			["org.springframework.stereotype.Component", .5],
			["org.springframework.web.client.RestClient", .5],
			["java.time.Duration", .4]
		],
		Config: [
			["org.springframework.context.annotation.Configuration", .9],
			["org.springframework.context.annotation.Bean", .8],
			["org.springframework.beans.factory.annotation.Value", .5],
			["org.springframework.boot.context.properties.ConfigurationProperties", .3]
		],
		Event: [
			["java.time.Instant", .7],
			["java.util.UUID", .6],
			["com.fasterxml.jackson.annotation.JsonProperty", .4]
		],
		Request: [
			["jakarta.validation.constraints.NotNull", .5],
			["jakarta.validation.constraints.NotBlank", .3],
			["com.fasterxml.jackson.annotation.JsonProperty", .4]
		],
		Response: [["com.fasterxml.jackson.annotation.JsonProperty", .5], ["com.fasterxml.jackson.annotation.JsonIgnore", .15]],
		Listener: [["org.springframework.kafka.annotation.KafkaListener", .7], ["org.springframework.kafka.core.KafkaTemplate", .2]],
		Processor: [
			["java.util.concurrent.CompletableFuture", .5],
			["java.util.concurrent.ExecutorService", .4],
			["java.util.concurrent.TimeUnit", .3]
		],
		model: [
			["jakarta.persistence.Entity", .6],
			["jakarta.persistence.Table", .3],
			["jakarta.persistence.Id", .6],
			["jakarta.persistence.GeneratedValue", .4],
			["jakarta.persistence.Column", .5]
		]
	},
	Kotlin: {
		ViewModel: [
			["dagger.hilt.android.lifecycle.HiltViewModel", .6],
			["kotlinx.coroutines.flow.StateFlow", .8],
			["kotlinx.coroutines.flow.MutableStateFlow", .8]
		],
		Repository: [
			["kotlinx.coroutines.flow.Flow", .6],
			["kotlinx.coroutines.Dispatchers", .4],
			["retrofit2.Retrofit", .15]
		],
		Screen: [
			["androidx.compose.runtime.Composable", .9],
			["androidx.compose.ui.Modifier", .8],
			["androidx.compose.runtime.State", .4],
			["androidx.compose.runtime.MutableState", .3]
		],
		Service: [["javax.inject.Singleton", .4]],
		Mapper: [["kotlin.jvm.functions.Function1", .3]],
		UseCase: [["kotlin.Result", .4], ["kotlinx.coroutines.flow.Flow", .3]],
		Client: [
			["retrofit2.Retrofit", .5],
			["retrofit2.http.GET", .6],
			["retrofit2.http.POST", .3],
			["retrofit2.http.Path", .3],
			["retrofit2.http.Body", .3],
			["okhttp3.OkHttpClient", .4]
		],
		State: [["kotlin.collections.List", .5]]
	}
};
/** What a test refers to. */
var TESTS = {
	Java: [
		["org.junit.jupiter.api.Test", .95],
		["org.junit.jupiter.api.BeforeEach", .5],
		["org.junit.jupiter.api.DisplayName", .3],
		["org.junit.jupiter.api.Nested", .1],
		["org.junit.jupiter.api.Assertions", .4],
		["org.assertj.core.api.Assertions", .6],
		["org.mockito.Mockito", .6],
		["org.mockito.Mock", .5],
		["org.mockito.InjectMocks", .4],
		["org.junit.jupiter.api.extension.ExtendWith", .4],
		["org.mockito.junit.jupiter.MockitoExtension", .4],
		["org.springframework.boot.test.context.SpringBootTest", .1],
		["java.lang.String", .5],
		["java.util.List", .3],
		["java.util.UUID", .3],
		["java.util.Optional", .2]
	],
	Kotlin: [
		["org.junit.Test", .95],
		["org.junit.Before", .4],
		["org.junit.Assert", .5],
		["io.mockk.impl.annotations.MockK", .5],
		["kotlinx.coroutines.test.TestScope", .3],
		["kotlin.String", .4],
		["kotlin.collections.List", .3]
	]
};
/** A type's kind and direct supertypes, or null for one outside the vocabulary. */
function shapeOf(type) {
	return SHAPES[type] ?? null;
}
/** The root of the hierarchy: what a class with no other superclass extends. */
function rootType(label) {
	return label === "Java" ? OBJECT : ANY;
}
// src/source/synthetic-run.ts
/** A seeded random number generator: the same seed gives the same numbers. */
function random(seed) {
	let s = seed | 0;
	return () => {
		s = s + 1831565813 | 0;
		let t = Math.imul(s ^ s >>> 15, 1 | s);
		t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
		return ((t ^ t >>> 14) >>> 0) / 4294967296;
	};
}
var SHARES = {
	1: [{
		label: "Java",
		share: 1
	}],
	2: [{
		label: "Java",
		share: .6
	}, {
		label: "TypeScript",
		share: .4
	}],
	4: [
		{
			label: "Java",
			share: .44
		},
		{
			label: "TypeScript",
			share: .24
		},
		{
			label: "Kotlin",
			share: .18
		},
		{
			label: "Python",
			share: .14
		}
	],
	5: [
		{
			label: "Java",
			share: .38
		},
		{
			label: "TypeScript",
			share: .22
		},
		{
			label: "Kotlin",
			share: .16
		},
		{
			label: "Python",
			share: .14
		},
		{
			label: "Go",
			share: .1
		}
	]
};
var BASES = [
	"payments",
	"checkout",
	"billing",
	"inventory",
	"search",
	"auth",
	"gateway",
	"catalog",
	"orders",
	"notifications",
	"reporting",
	"ledger",
	"shipping",
	"pricing",
	"accounts",
	"profile",
	"analytics",
	"scheduler",
	"config",
	"audit",
	"onboarding",
	"recommendations",
	"fraud",
	"identity",
	"messaging",
	"media",
	"sync",
	"exports",
	"loyalty",
	"returns",
	"tax",
	"warehouse",
	"support",
	"feature-flags",
	"rate-limiter",
	"events",
	"documents",
	"invoicing",
	"subscriptions",
	"webhooks"
];
var SUFFIX = {
	Java: [
		"service",
		"api",
		"core",
		"batch",
		"worker"
	],
	TypeScript: [
		"web",
		"ui",
		"dashboard",
		"sdk-js",
		"admin"
	],
	Kotlin: [
		"android",
		"service",
		"mobile",
		"sdk"
	],
	Python: [
		"ml",
		"scripts",
		"etl",
		"pipeline"
	],
	Go: [
		"svc",
		"cli",
		"proxy",
		"agent"
	],
	Terraform: [
		"infra",
		"terraform",
		"deploy",
		"platform"
	]
};
var CODE = {
	Java: {
		pkg: [
			"api",
			"service",
			"model",
			"repository",
			"config",
			"events",
			"client",
			"util"
		],
		cls: [
			"Controller",
			"Service",
			"Repository",
			"Mapper",
			"Validator",
			"Client",
			"Config",
			"Event",
			"Request",
			"Response",
			"Listener",
			"Processor"
		],
		fn: [
			"create",
			"find",
			"update",
			"delete",
			"validate",
			"handle",
			"map",
			"load",
			"refund",
			"publish",
			"retry",
			"toDto",
			"process",
			"list",
			"apply",
			"build"
		],
		sym: [
			"log",
			"repository",
			"clock",
			"mapper",
			"client",
			"properties",
			"timeout",
			"maxRetries"
		]
	},
	Kotlin: {
		pkg: [
			"ui",
			"data",
			"domain",
			"di",
			"network",
			"model"
		],
		cls: [
			"ViewModel",
			"Repository",
			"Screen",
			"Service",
			"Mapper",
			"UseCase",
			"Client",
			"State"
		],
		fn: [
			"load",
			"observe",
			"submit",
			"refresh",
			"map",
			"fetch",
			"save",
			"toUi",
			"onClick",
			"collect"
		],
		sym: [
			"state",
			"repository",
			"dispatcher",
			"scope",
			"api"
		]
	},
	TypeScript: {
		pkg: [
			"components",
			"hooks",
			"api",
			"utils",
			"store",
			"pages",
			"types"
		],
		cls: [
			"Form.tsx",
			"List.tsx",
			"Card.tsx",
			".api.ts",
			".store.ts",
			".types.ts",
			".utils.ts",
			"Page.tsx"
		],
		fn: [
			"use",
			"fetch",
			"format",
			"render",
			"handle",
			"select",
			"parse",
			"create",
			"to",
			"map"
		],
		sym: [
			"props",
			"state",
			"defaultOptions",
			"queryKey",
			"schema",
			"initialState"
		]
	},
	Python: {
		pkg: [
			"etl",
			"models",
			"tasks",
			"io",
			"utils",
			"cli"
		],
		cls: [
			"extract.py",
			"load.py",
			"transform.py",
			"models.py",
			"tasks.py",
			"client.py",
			"schema.py",
			"utils.py"
		],
		fn: [
			"load",
			"extract",
			"transform",
			"write",
			"read",
			"parse",
			"run",
			"validate",
			"to_frame",
			"retry"
		],
		sym: [
			"logger",
			"batch_size",
			"session",
			"settings",
			"engine"
		]
	},
	Go: {
		pkg: [
			"handler",
			"store",
			"config",
			"server",
			"client",
			"internal"
		],
		cls: [
			"handler.go",
			"store.go",
			"server.go",
			"client.go",
			"config.go",
			"routes.go",
			"middleware.go"
		],
		fn: [
			"New",
			"Get",
			"List",
			"Create",
			"Delete",
			"Serve",
			"Handle",
			"Close",
			"Open",
			"Validate"
		],
		sym: [
			"cfg",
			"db",
			"mu",
			"logger",
			"ctx"
		]
	}
};
var EXTRA = [
	"Job",
	"Batch",
	"Snapshot",
	"Record",
	"Query",
	"Summary",
	"Policy",
	"Schedule",
	"Token",
	"Cursor",
	"Rule",
	"Report"
];
var LANGUAGE_OF = {
	Java: "java",
	TypeScript: "typescript",
	Kotlin: "kotlin",
	Python: "python",
	Go: "go",
	Terraform: "hcl"
};
/** How long each tool's build takes next to a Maven build of the same size. */
var TOOL_TIME = {
	maven: 1,
	gradle: 1.25,
	npm: 1.1,
	python: .6,
	go: .5,
	none: .35
};
/** Why a build of each tool fails. */
var FAILURES = {
	maven: ["Could not resolve dependencies for project com.acme:app:jar:1.0.0", "Compilation failure: cannot find symbol, \"symbol: class Generated\""],
	gradle: ["Execution failed for task ':compileJava'. Compilation failed, see the compiler output for details.", "Could not resolve all files for configuration :compileClasspath."],
	npm: ["npm ERR! code ERESOLVE: unable to resolve dependency tree"],
	python: ["Could not install the dependencies that pyproject.toml lists"],
	go: ["go: inconsistent vendoring in the module"],
	none: ["The repository could not be read"]
};
var PARAMETER_TYPES = {
	Java: [
		"java.lang.String",
		"long",
		"int",
		"java.util.UUID",
		"boolean"
	],
	Kotlin: [
		"kotlin.String",
		"kotlin.Long",
		"kotlin.Int",
		"kotlin.Boolean"
	],
	TypeScript: [
		"string",
		"number",
		"boolean",
		"Options"
	],
	Python: [
		"str",
		"int",
		"dict",
		"list"
	],
	Go: [
		"context.Context",
		"string",
		"int",
		"error"
	]
};
/** Library classes outside the run, which some made-up classes extend. */
var LIBRARY = {
	Java: {
		Repository: "org.springframework.data.repository.CrudRepository",
		Event: "java.io.Serializable",
		Listener: "java.util.EventListener",
		Exception: "java.lang.RuntimeException"
	},
	Kotlin: {
		ViewModel: "androidx.lifecycle.ViewModel",
		Screen: "androidx.activity.ComponentActivity"
	},
	TypeScript: {},
	Python: {},
	Go: {}
};
/** When a made-up run starts unless told otherwise, so the same options give the same run. */
var SYNTHETIC_START = Date.UTC(2026, 10, 25, 14, 0, 0);
/** What a made-up test's methods are called. */
var TEST_METHODS = [
	"shouldCreate",
	"shouldFind",
	"shouldUpdate",
	"shouldDelete",
	"shouldRejectInvalidInput",
	"shouldReturnEmptyWhenMissing",
	"shouldRetryOnFailure",
	"shouldPublishEvent",
	"shouldMapAllFields"
];
/** The kind and supertypes of a class a repository declares, as type attribution would find them. */
function ownShape(c, label) {
	const lib = c.supertype;
	const libShape = lib ? shapeOf(lib) : null;
	const libIsClass = libShape !== null && libShape[0] === "class";
	if (c.kind === "interface") return ["interface", lib ? [lib] : []];
	const base = c.kind === "record" ? "java.lang.Record" : c.kind === "enum" ? label === "Java" ? "java.lang.Enum" : "kotlin.Enum" : rootType(label);
	const supers = [lib && libIsClass ? lib : base];
	if (lib && !libIsClass) supers.push(lib);
	return [c.kind, supers];
}
/**
* How many steps through members the walk takes from the types a file binds, as the CLI's
* cap has it. A step goes from a type to a method or field, and on to the types it names.
*/
var WALK_STEPS = 1;
/** A number from a string, the same each time, for choices that draw no random numbers. */
function hashOf(text) {
	let h = 2166136261;
	for (let k = 0; k < text.length; k++) {
		h ^= text.charCodeAt(k);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}
function choose(options, key) {
	return options[hashOf(key) % options.length];
}
/** What a made-up class's methods return, by language. */
var RETURNS = {
	Java: [
		"void",
		"void",
		"java.lang.String",
		"java.util.List",
		"java.util.Optional",
		"java.util.Map<java.lang.String,java.lang.Object>",
		"boolean"
	],
	Kotlin: [
		"kotlin.Unit",
		"kotlin.String",
		"kotlin.collections.List",
		"kotlinx.coroutines.flow.Flow",
		"kotlin.Result",
		"kotlin.Boolean"
	]
};
/** What a made-up class's fields hold, by language. */
var FIELD_TYPES = {
	Java: [
		"java.lang.String",
		"java.util.List",
		"java.util.Map",
		"java.time.Instant",
		"java.util.UUID",
		"org.slf4j.Logger",
		"java.math.BigDecimal"
	],
	Kotlin: [
		"kotlin.String",
		"kotlin.collections.List",
		"kotlinx.coroutines.flow.MutableStateFlow",
		"kotlin.Int",
		"kotlinx.coroutines.CoroutineDispatcher"
	]
};
/** What the methods of a class with one of these roles return. */
var ROLE_RETURNS = {
	Controller: "org.springframework.http.ResponseEntity",
	Repository: "java.util.Optional",
	ViewModel: "kotlinx.coroutines.flow.StateFlow"
};
/** Library types whose type parameters are bounded by Object, so the walk takes an argument row to it. */
var BOUNDED = /* @__PURE__ */ new Set([
	"java.util.List",
	"java.util.Map",
	"java.util.Optional",
	"java.util.stream.Stream",
	"java.util.function.Function",
	"java.util.Comparator",
	"java.util.Collection"
]);
/**
* The methods and fields of a class a repository declares that the walk takes, from its
* declarations. A quarter are private, so the walk leaves them out. Choices draw no numbers,
* so the rest of the run stays the same.
*/
function ownMembers(c, decls, label, models) {
	const out = [];
	for (const d of decls) {
		if (d.parent !== c.identity || hashOf(d.identity) % 4 === 0) continue;
		if (d.kind === "method") {
			const params = d.identity.slice(d.identity.lastIndexOf("(") + 1, d.identity.lastIndexOf(")"));
			const returns = ROLE_RETURNS[c.role] ?? (c.role === "Service" && models.length ? choose(models, d.identity) : choose(RETURNS[label], d.identity));
			out.push(parseMember(`${d.name}(${params}):${returns}`));
		} else if (d.kind === "field") out.push(parseMember(`${d.name}:${choose(FIELD_TYPES[label], d.identity)}`));
	}
	return out;
}
/**
* Type attribution's walk for a Java or Kotlin repository, as the format describes it. From
* the types each file binds it goes breadth first to their supertypes and type arguments,
* which take no step, and to their members and the types in those members' signatures, which
* take one. It takes WALK_STEPS steps at most. What it has seen, with how many steps it took
* to get there, lasts the repository's build. A node it reaches again in fewer steps it
* walks again.
*/
function typeWalk(label, code, tests, binds) {
	const owners = /* @__PURE__ */ new Map();
	for (const f of [...code, ...tests.map((t) => t.draft)]) for (const c of f.jvm?.classes ?? []) if (!owners.has(c.fqn) && f.decls.some((d) => d.identity === c.identity)) owners.set(c.fqn, {
		c,
		decls: f.decls
	});
	const models = [...owners.values()].filter(({ c }) => c.role === "Request" || c.role === "Response" || c.role === "Event").map(({ c }) => c.fqn);
	const shapeOfType = (type) => {
		const own = owners.get(type);
		if (own) return ownShape(own.c, label);
		return shapeOf(type) ?? reachedShape(type);
	};
	const supertypesOf = (type) => {
		const [kind, supers] = shapeOfType(type);
		if (label === "Java" && kind === "interface" && supers.length === 0) return ["java.lang.Object"];
		return supers;
	};
	const argumentsOf = (type) => {
		const own = owners.get(type);
		if (own) return own.c.role === "Repository" && models.length ? [choose(models, type), label === "Java" ? "java.lang.Long" : "kotlin.Long"] : [];
		return BOUNDED.has(type) ? ["java.lang.Object"] : [];
	};
	const memberCache = /* @__PURE__ */ new Map();
	const membersFor = (type) => {
		let m = memberCache.get(type);
		if (!m) {
			const own = owners.get(type);
			m = own ? ownMembers(own.c, own.decls, label, models) : membersOf(type);
			memberCache.set(type, m);
		}
		return m;
	};
	const nodes = /* @__PURE__ */ new Map();
	const typeNode = (fqn, kind) => {
		const identity = `type:${fqn}`;
		if (!nodes.has(identity)) nodes.set(identity, {
			identity,
			kind: "type",
			name: fqn,
			classKind: kind ?? shapeOfType(fqn)[0],
			parameters: null
		});
		return identity;
	};
	const memberNode = (fqn, m) => {
		const identity = m.kind === "type_method" ? `type_method:${fqn}:${m.name}(${m.parameters.join(",")})` : `type_field:${fqn}:${m.name}`;
		if (!nodes.has(identity)) nodes.set(identity, {
			identity,
			kind: m.kind,
			name: m.name,
			classKind: null,
			parameters: m.kind === "type_method" ? m.parameters.length : null
		});
		return identity;
	};
	const best = /* @__PURE__ */ new Map();
	const edges = [];
	let k = 0;
	while (k < binds.length) {
		const time = binds[k].time;
		const queue = [];
		const reach = (step) => {
			const known = best.get(step.identity);
			if (known === void 0 || step.steps < known) {
				best.set(step.identity, step.steps);
				queue.push(step);
			}
		};
		for (; k < binds.length && binds[k].time === time; k++) {
			const b = binds[k];
			reach({
				identity: typeNode(b.type, b.kind),
				steps: 0,
				type: b.type,
				member: null
			});
		}
		for (let q = 0; q < queue.length; q++) {
			const step = queue[q];
			const edge = (child, kind) => edges.push({
				time,
				parent: step.identity,
				child,
				kind
			});
			const toType = (type, kind) => {
				if (type === step.type) return;
				const identity = typeNode(type);
				edge(identity, kind);
				reach({
					identity,
					steps: step.steps,
					type,
					member: null
				});
			};
			if (step.member) {
				for (const t of step.member.signature) toType(t, "signature");
				continue;
			}
			const type = step.type;
			if (step.steps < WALK_STEPS) for (const m of membersFor(type)) {
				const identity = memberNode(type, m);
				edge(identity, "member");
				reach({
					identity,
					steps: step.steps + 1,
					type: null,
					member: m
				});
			}
			for (const s of supertypesOf(type)) toType(s, "supertype");
			for (const a of argumentsOf(type)) toType(a, "argument");
		}
	}
	const once = /* @__PURE__ */ new Set();
	const rows = edges.filter((e) => {
		const key = `${e.parent}\u0001${e.child}\u0001${e.kind}`;
		if (once.has(key)) return false;
		once.add(key);
		return true;
	});
	return {
		nodes: [...nodes.values()],
		edges: rows
	};
}
/** Times for n files spread evenly over windows, as one long window of their lengths. */
function spread(n, windows) {
	const times = new Array(n);
	if (windows.length === 0) return times.fill(Number.POSITIVE_INFINITY);
	let length = 0;
	for (const [a, b] of windows) length += Math.max(0, b - a);
	let w = 0;
	let before = 0;
	for (let k = 0; k < n; k++) {
		const at = length * (k + .5) / n;
		while (w < windows.length - 1 && before + (windows[w][1] - windows[w][0]) < at) {
			before += windows[w][1] - windows[w][0];
			w++;
		}
		times[k] = Math.round(windows[w][0] + (at - before));
	}
	return times;
}
var cap = (s) => s[0].toUpperCase() + s.slice(1);
var lower = (s) => s[0].toLowerCase() + s.slice(1);
/**
* A made-up run: repositories with names, languages and sizes after the design mock, build
* tools and times, and each repository's tree and steps with identity strings as the spec
* writes them. The same options always give the same run.
*/
var SyntheticRun = class {
	repositories = [];
	started;
	/** When the last build ends, in milliseconds since the run started. */
	duration;
	seed;
	labels = [];
	names = [];
	/** How long each build would take if it didn't fail. */
	full = [];
	constructor(options) {
		const n = Math.max(1, Math.min(1e5, Math.floor(options.repositories)));
		this.seed = options.seed ?? 2026;
		this.started = options.started ?? SYNTHETIC_START;
		const shares = SHARES[options.languages ?? 4] ?? SHARES[4];
		const failedShare = options.failedShare ?? .06;
		const parallel = options.parallel ?? (n <= 30 ? 1 : n <= 1e3 ? 4 : 16);
		const buildTime = options.buildTime ?? 2e4;
		const r = random(this.seed);
		const gauss = () => {
			let v = 0;
			for (let i = 0; i < 6; i++) v += r();
			return (v - 3) / Math.sqrt(.5);
		};
		const infraShare = options.infrastructure ?? .06;
		const infraCount = Math.min(n, Math.max(n >= 8 && infraShare > 0 ? 1 : 0, Math.round(n * infraShare)));
		const infra = /* @__PURE__ */ new Set();
		while (infra.size < infraCount) infra.add(Math.floor(r() * n));
		const used = /* @__PURE__ */ new Set();
		for (let i = 0; i < n; i++) {
			let v = r();
			let li = 0;
			while (li < shares.length - 1 && v > shares[li].share) {
				v -= shares[li].share;
				li++;
			}
			const label = infra.has(i) ? "Terraform" : shares[li].label;
			const tool = label === "Java" ? r() < .6 ? "maven" : "gradle" : label === "Kotlin" ? "gradle" : label === "TypeScript" ? "npm" : label === "Python" ? "python" : label === "Go" ? "go" : "none";
			const org = label === "Kotlin" ? "acme-mobile" : label === "Python" ? "acme-data" : label === "Terraform" ? "acme-infra" : r() < .5 ? "acme" : "acme-platform";
			const sfx = SUFFIX[label];
			let name = "";
			let base = "";
			let suffix = "";
			let tag = "";
			for (let k = 0; k < 1e3; k++) {
				base = BASES[Math.floor(r() * BASES.length)];
				suffix = sfx[Math.floor(r() * sfx.length)];
				tag = k > 4 ? String(k > 6 ? i : 2 + Math.floor(r() * 90)) : "";
				name = `${org}/${base}-${suffix}${tag ? `-${tag}` : ""}`;
				if (!used.has(name)) break;
			}
			used.add(name);
			this.labels.push(label);
			this.names.push({
				base,
				suffix,
				tag
			});
			this.repositories.push({
				index: i,
				origin: "github.com",
				path: name,
				branch: "main",
				identity: `repository:github.com/${name}@main`,
				language: LANGUAGE_OF[label],
				tool,
				size: Math.exp(1.2 * gauss()),
				start: 0,
				end: 0,
				outcome: "Succeeded",
				failureReason: null
			});
		}
		const bySize = [...this.repositories].sort((a, b) => a.size - b.size);
		const big = bySize.slice(Math.floor(n * .6));
		const fails = n < 3 ? 0 : Math.round(n * failedShare);
		for (let k = 0; k < fails && big.length > 0; k++) {
			const pick = big.splice(Math.floor(r() * big.length), 1)[0];
			pick.outcome = "Failed";
			const reasons = FAILURES[pick.tool];
			pick.failureReason = reasons[Math.floor(r() * reasons.length)];
		}
		if (n >= 20) {
			const small = bySize.slice(0, Math.max(1, Math.floor(n * .05)));
			const pick = small[Math.floor(r() * small.length)];
			if (pick.outcome === "Succeeded") pick.outcome = "Skipped";
		}
		const free = new Float64Array(Math.max(1, parallel));
		for (const repo of this.repositories) {
			let w = 0;
			for (let k = 1; k < free.length; k++) if (free[k] < free[w]) w = k;
			const whole = repo.outcome === "Skipped" ? 300 : buildTime * TOOL_TIME[repo.tool] * (.3 + .7 * repo.size ** .8) * (.8 + .4 * r());
			const d = repo.outcome === "Failed" ? whole * FAIL_POINT[repo.tool] : whole;
			this.full.push(whole);
			repo.start = Math.round(free[w] + 50);
			repo.end = Math.round(repo.start + d);
			free[w] = repo.end;
		}
		let last = 0;
		for (const repo of this.repositories) last = Math.max(last, repo.end);
		this.duration = last + 200;
	}
	/**
	* A repository's tree and steps: what its build finds and does, and when. The same every
	* time it is asked.
	*/
	tree(index) {
		const repo = this.repositories[index];
		const label = this.labels[index];
		const g = random(this.seed * 1000003 + index * 7919 + 17);
		const out = {
			declarations: [],
			supertypes: [],
			binds: [],
			typeNodes: [],
			typeEdges: [],
			steps: [],
			files: 0,
			lines: 0
		};
		if (repo.outcome === "Skipped") return out;
		const name = repo.path.slice(repo.path.indexOf("/") + 1);
		const stepRandom = random(this.seed * 7000003 + index * 104729 + 31);
		const modules = modulesFor(repo.tool, name, repo.size, stepRandom);
		const failAt = repo.outcome === "Failed" ? repo.end - 20 : null;
		const plan = planSteps({
			tool: repo.tool,
			name,
			modules,
			kotlin: label === "Kotlin",
			start: repo.start,
			duration: this.full[index],
			failAt,
			random: stepRandom
		});
		out.steps = plan.steps;
		const code = label === "Terraform" ? [] : this.codeFiles(index, g, modules);
		const other = this.otherFiles(index, g, modules);
		const tests = label === "Java" || label === "Kotlin" ? this.attribute(index, label, code) : [];
		const place = (file, time) => {
			if (failAt !== null && time >= failAt) return;
			for (const d of file.decls) out.declarations.push({
				...d,
				time
			});
			for (const st of file.supers) out.supertypes.push({
				...st,
				time
			});
			for (const b of file.binds ?? []) out.binds.push({
				...b,
				time
			});
		};
		const codeTimes = spread(code.length, plan.code);
		code.forEach((f, k) => place(f, codeTimes[k]));
		for (const t of tests) place(t.draft, codeTimes[t.follows]);
		const otherTimes = spread(other.length, plan.resources);
		other.forEach((f, k) => place(f, otherTimes[k]));
		out.declarations.sort((a, b) => a.time - b.time);
		out.supertypes.sort((a, b) => a.time - b.time);
		out.binds.sort((a, b) => a.time - b.time);
		if (label === "Java" || label === "Kotlin") {
			const walk = typeWalk(label, code, tests, out.binds);
			out.typeNodes = walk.nodes;
			out.typeEdges = walk.edges;
		}
		out.files = code.length + tests.length + other.length;
		for (const f of [
			...code,
			...tests.map((t) => t.draft),
			...other
		]) out.lines += f.lines;
		return out;
	}
	/**
	* Type attribution for a Java or Kotlin repository: tests for some of its classes, and the
	* binds of every file and class. It draws from its own numbers.
	*/
	attribute(index, label, code) {
		const r = random(this.seed * 11000003 + index * 15485863 + 47);
		const repo = this.repositories[index];
		const own = [];
		for (const f of code) for (const c of f.jvm?.classes ?? []) own.push(c);
		const tests = [];
		code.forEach((f, k) => {
			const jvm = f.jvm;
			const subject = jvm?.classes[0];
			if (!jvm || !subject || subject.role === "Request" || subject.role === "Response" || jvm.seg === "common" || r() >= .45) return;
			const name = `${subject.fqn.slice(jvm.pkg.length + 1)}Test`;
			const sources = label === "Java" ? "java" : "kotlin";
			const path = `${jvm.dir}src/test/${sources}/${jvm.pkg.replace(/\./g, "/")}/${name}${label === "Java" ? ".java" : ".kt"}`;
			const identity = `file:${repo.identity}:${path}`;
			const fqn = `${jvm.pkg}.${name}`;
			const classIdentity = `class:${repo.identity}:${fqn}`;
			const decls = [{
				parent: jvm.pkgIdentity,
				identity,
				kind: "file",
				name: path,
				language: LANGUAGE_OF[label],
				classKind: null,
				parameters: null
			}, {
				parent: identity,
				identity: classIdentity,
				kind: "class",
				name,
				language: null,
				classKind: "class",
				parameters: null
			}];
			const methods = /* @__PURE__ */ new Set();
			const wanted = 2 + Math.floor(r() * 4);
			for (let m = 0; m < wanted; m++) methods.add(TEST_METHODS[Math.floor(r() * TEST_METHODS.length)]);
			for (const fn of methods) decls.push({
				parent: classIdentity,
				identity: `method:${classIdentity}:${fn}()`,
				kind: "method",
				name: fn,
				language: null,
				classKind: null,
				parameters: 0
			});
			tests.push({
				follows: k,
				draft: {
					decls,
					supers: [],
					lines: 20 + 12 * methods.size,
					jvm: {
						...jvm,
						identity,
						classes: [{
							identity: classIdentity,
							fqn,
							kind: "class",
							role: "Test",
							supertype: null
						}, subject],
						params: []
					}
				}
			});
		});
		for (const f of [...code, ...tests.map((t) => t.draft)]) this.bindFile(f, label, own, r);
		return tests;
	}
	/**
	* A file's binds: each class it declares to its own type, and the file to the types its code
	* refers to. That is the language's common types, those of the class's role and package, the
	* types its methods take, what its classes extend, and a few of the repository's own classes.
	* A test refers to the class it tests and to the test libraries.
	*/
	bindFile(f, label, own, r) {
		const jvm = f.jvm;
		if (!jvm) return;
		const binds = [];
		f.binds = binds;
		const seen = /* @__PURE__ */ new Set();
		const bind = (node, type, kind) => {
			const key = `${node}\u0001${type}`;
			if (!seen.has(key)) {
				seen.add(key);
				binds.push({
					node,
					type,
					kind
				});
			}
		};
		const file = jvm.identity;
		const use = (usage) => {
			for (const [type, share] of usage) if (r() < share) bind(file, type, shapeOf(type)?.[0] ?? "class");
		};
		const [first, subject] = jvm.classes;
		const test = first?.role === "Test";
		for (const c of test ? [first] : jvm.classes) bind(c.identity, c.fqn, c.kind);
		if (test) {
			bind(file, first.fqn, first.kind);
			bind(file, subject.fqn, subject.kind);
			use(TESTS[label]);
			return;
		}
		for (const c of jvm.classes) if (r() < .7) bind(file, c.fqn, c.kind);
		use(CORE[label]);
		const roles = ROLES[label];
		for (const key of [first?.role ?? "", jvm.seg]) if (Object.hasOwn(roles, key)) use(roles[key]);
		for (const p of jvm.params) if (p.includes(".")) bind(file, p, shapeOf(p)?.[0] ?? "class");
		for (const c of jvm.classes) if (c.supertype) bind(file, c.supertype, shapeOf(c.supertype)?.[0] ?? "class");
		const others = Math.floor(r() * 4);
		for (let k = 0; k < others && own.length > 1; k++) {
			const o = own[Math.floor(r() * own.length)];
			if (!jvm.classes.includes(o)) bind(file, o.fqn, o.kind);
		}
	}
	/** The repository's code files, with their declarations and supertypes. */
	codeFiles(index, g, modules) {
		const repo = this.repositories[index];
		const label = this.labels[index];
		const code = CODE[label];
		const lang = LANGUAGE_OF[label];
		const codeModules = modules.filter((m) => !m.aggregator && m.dir !== "");
		const { base, suffix: repoSuffix, tag } = this.names[index];
		const words = base.split("-");
		const jvm = label === "Java" || label === "Kotlin";
		const camel = words.map(cap).join("") + (jvm ? repoSuffix.split("-").map(cap).join("") + tag : "");
		const noun = cap(words[0]);
		const flat = words.join("");
		const snake = words.join("_");
		const pick = (arr, n) => {
			const a = [...arr];
			for (let k = a.length - 1; k > 0; k--) {
				const j = Math.floor(g() * (k + 1));
				[a[k], a[j]] = [a[j], a[k]];
			}
			return a.slice(0, n);
		};
		const files = [];
		const usedNames = /* @__PURE__ */ new Set();
		const pool = pick(code.cls, code.cls.length);
		let pi = 0;
		const nextName = () => {
			for (let tries = 0; tries < 60; tries++) {
				const sfx = pool[pi % pool.length];
				const extra = pi >= pool.length ? EXTRA[Math.floor(g() * EXTRA.length)] : "";
				pi++;
				const nm = jvm ? camel + extra + sfx : label === "TypeScript" ? sfx[0] === "." ? lower(words[0] + extra) + sfx : camel + extra + sfx : (extra ? `${extra.toLowerCase()}_` : "") + sfx;
				if (!usedNames.has(nm)) {
					usedNames.add(nm);
					return nm;
				}
			}
			return `${camel}${pi}`;
		};
		const s = repo.size;
		const packageCount = Math.max(2, Math.min(24, Math.round(2 + 2.5 * Math.sqrt(s))));
		let pkgIndex = 0;
		for (const seg of pick(code.pkg, Math.min(code.pkg.length, packageCount))) {
			const moduleDir = codeModules.length ? `${codeModules[pkgIndex++ % codeModules.length].dir}/` : "";
			const pkgName = jvm ? `com.acme.${flat}.${seg}` : label === "TypeScript" ? `src/${seg}` : label === "Python" ? `${snake}/${seg}` : `internal/${seg}`;
			const pkgIdentity = `package:${repo.identity}:${pkgName}`;
			const pkg = {
				parent: repo.identity,
				identity: pkgIdentity,
				kind: "package",
				name: pkgName,
				language: null,
				classKind: null,
				parameters: null
			};
			let first = true;
			const fileCount = Math.max(1, Math.min(40, 1 + Math.floor(g() * 5 * Math.sqrt(s) + 1)));
			for (let q = 0; q < fileCount; q++) {
				const decls = [];
				const supers = [];
				if (first) {
					decls.push(pkg);
					first = false;
				}
				const cls = nextName();
				const fileName = jvm ? `${cls}${label === "Java" ? ".java" : label === "Kotlin" ? ".kt" : ""}` : cls;
				const filePath = `${jvm ? `${moduleDir}src/main/${label === "Java" ? "java" : "kotlin"}/com/acme/${flat}/${seg}` : pkgName}/${fileName}`;
				const fileIdentity = `file:${repo.identity}:${filePath}`;
				decls.push({
					parent: pkgIdentity,
					identity: fileIdentity,
					kind: "file",
					name: filePath,
					language: lang,
					classKind: null,
					parameters: null
				});
				let lines = 12;
				const owners = [];
				const classes = [];
				const params = [];
				if (jvm) {
					const suffix = code.cls.find((c) => cls.endsWith(c)) ?? "";
					const classKind = label === "Kotlin" && suffix === "UseCase" ? "object" : suffix === "Repository" && label === "Java" ? "interface" : suffix === "Request" || suffix === "Response" ? label === "Java" ? "record" : "class" : g() < .05 ? "enum" : "class";
					const classIdentity = `class:${repo.identity}:${pkgName}.${cls}`;
					decls.push({
						parent: fileIdentity,
						identity: classIdentity,
						kind: "class",
						name: cls,
						language: null,
						classKind,
						parameters: null
					});
					owners.push({
						identity: classIdentity,
						className: cls
					});
					const lib = LIBRARY[label][suffix];
					classes.push({
						identity: classIdentity,
						fqn: `${pkgName}.${cls}`,
						kind: classKind,
						role: suffix,
						supertype: lib ?? null
					});
					if (lib) supers.push({
						class: classIdentity,
						supertype: `class:${repo.identity}:${lib}`,
						supertypeName: lib.slice(lib.lastIndexOf(".") + 1)
					});
					if (g() < .08) {
						const second = `${cls}Support`;
						const secondIdentity = `class:${repo.identity}:${pkgName}.${second}`;
						decls.push({
							parent: fileIdentity,
							identity: secondIdentity,
							kind: "class",
							name: second,
							language: null,
							classKind: "class",
							parameters: null
						});
						owners.push({
							identity: secondIdentity,
							className: second
						});
						classes.push({
							identity: secondIdentity,
							fqn: `${pkgName}.${second}`,
							kind: "class",
							role: suffix,
							supertype: null
						});
					}
					if (label === "Kotlin" && g() < .15) owners.push({
						identity: fileIdentity,
						className: null
					});
				} else {
					owners.push({
						identity: fileIdentity,
						className: null
					});
					if (g() < (label === "Go" ? .5 : .3)) {
						const typeName = label === "Go" ? `${noun}${cap(seg)}` : `${camel}${cap(seg)}`;
						const classIdentity = `class:${fileIdentity}:${typeName}`;
						decls.push({
							parent: fileIdentity,
							identity: classIdentity,
							kind: "class",
							name: typeName,
							language: null,
							classKind: "class",
							parameters: null
						});
						owners.push({
							identity: classIdentity,
							className: typeName
						});
					}
				}
				for (const owner of owners) {
					const members = 2 + Math.floor(g() * (5 + 3 * Math.min(3, s)));
					const usedMembers = /* @__PURE__ */ new Set();
					for (let m = 0; m < members; m++) {
						const v = code.fn[Math.floor(g() * code.fn.length)];
						const withNoun = g() < .55;
						const fn = label === "Python" ? withNoun ? `${v}_${words[0]}` : v : label === "TypeScript" && v === "use" ? `use${camel}` : withNoun ? v + noun : v;
						if (usedMembers.has(fn)) continue;
						usedMembers.add(fn);
						const types = PARAMETER_TYPES[label];
						const arity = Math.floor(g() * 3);
						const taken = [];
						for (let k = 0; k < arity; k++) taken.push(types[Math.floor(g() * types.length)]);
						params.push(...taken);
						decls.push({
							parent: owner.identity,
							identity: `method:${owner.identity}:${fn}(${taken.join(",")})`,
							kind: "method",
							name: fn,
							language: null,
							classKind: null,
							parameters: arity
						});
						lines += 6 + Math.floor(g() * 18);
					}
					for (const sym of pick(code.sym, 1 + Math.floor(g() * 3))) {
						decls.push({
							parent: owner.identity,
							identity: `field:${owner.identity}:${sym}`,
							kind: "field",
							name: sym,
							language: null,
							classKind: null,
							parameters: null
						});
						lines += 1;
					}
				}
				files.push({
					decls,
					supers,
					lines,
					jvm: jvm ? {
						identity: fileIdentity,
						pkg: pkgName,
						pkgIdentity,
						seg,
						dir: moduleDir,
						classes,
						params
					} : void 0
				});
			}
		}
		if (label === "Java" && g() < .12) {
			const pkgName = "com.acme.common";
			const filePath = `src/main/java/com/acme/common/Result.java`;
			const fileIdentity = `file:${repo.identity}:${filePath}`;
			const classIdentity = `class:${repo.identity}:${pkgName}.Result`;
			const decls = [
				{
					parent: repo.identity,
					identity: `package:${repo.identity}:${pkgName}`,
					kind: "package",
					name: pkgName,
					language: null,
					classKind: null,
					parameters: null
				},
				{
					parent: `package:${repo.identity}:${pkgName}`,
					identity: fileIdentity,
					kind: "file",
					name: filePath,
					language: "java",
					classKind: null,
					parameters: null
				},
				{
					parent: fileIdentity,
					identity: classIdentity,
					kind: "class",
					name: "Result",
					language: null,
					classKind: "class",
					parameters: null
				}
			];
			for (const [fn, params] of [
				["ok", ""],
				["error", "java.lang.String"],
				["isOk", ""]
			]) decls.push({
				parent: classIdentity,
				identity: `method:${classIdentity}:${fn}(${params})`,
				kind: "method",
				name: fn,
				language: null,
				classKind: null,
				parameters: params ? 1 : 0
			});
			files.push({
				decls,
				supers: [],
				lines: 40,
				jvm: {
					identity: fileIdentity,
					pkg: pkgName,
					pkgIdentity: `package:${repo.identity}:${pkgName}`,
					seg: "common",
					dir: "",
					classes: [{
						identity: classIdentity,
						fqn: `${pkgName}.Result`,
						kind: "class",
						role: "",
						supertype: null
					}],
					params: ["java.lang.String"]
				}
			});
		}
		return files;
	}
	/** The repository's other files, each in the package of its directory. */
	otherFiles(index, g, modules) {
		const repo = this.repositories[index];
		const label = this.labels[index];
		const { base } = this.names[index];
		const kind = label === "Terraform" ? "infrastructure" : LANGUAGE_OF[label];
		const out = [];
		const packages = /* @__PURE__ */ new Set();
		for (const f of otherFiles(repo.tool, kind, base, modules, repo.size, g)) {
			const decls = [];
			let parent = repo.identity;
			if (f.dir) {
				parent = `package:${repo.identity}:${f.dir}`;
				if (!packages.has(f.dir)) {
					packages.add(f.dir);
					decls.push({
						parent: repo.identity,
						identity: parent,
						kind: "package",
						name: f.dir,
						language: null,
						classKind: null,
						parameters: null
					});
				}
			}
			const path = f.dir ? `${f.dir}/${f.name}` : f.name;
			decls.push({
				parent,
				identity: `file:${repo.identity}:${path}`,
				kind: "file",
				name: path,
				language: f.language,
				classKind: null,
				parameters: null
			});
			out.push({
				decls,
				supers: [],
				lines: f.lines
			});
		}
		return out;
	}
};
// src/node/writer.ts
/** The tables of CODE_GRAPH_FORMAT.md, version 1. */
var SCHEMA = `
CREATE TABLE run (
  version  INTEGER NOT NULL,
  command  TEXT    NOT NULL,
  id       TEXT    NOT NULL,
  started  INTEGER NOT NULL,
  ended    INTEGER
);
CREATE TABLE repository (
  id              INTEGER PRIMARY KEY,
  node            INTEGER NOT NULL,
  origin          TEXT    NOT NULL,
  path            TEXT    NOT NULL,
  branch          TEXT,
  partition_name  TEXT,
  started         INTEGER
);
CREATE TABLE node (
  id          INTEGER PRIMARY KEY,
  identity    INTEGER NOT NULL UNIQUE,
  kind        TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  language    TEXT,
  class_kind  TEXT,
  parameters  INTEGER
);
CREATE TABLE contains (
  id          INTEGER PRIMARY KEY,
  parent      INTEGER NOT NULL,
  child       INTEGER NOT NULL,
  repository  INTEGER NOT NULL,
  time        INTEGER NOT NULL,
  UNIQUE (repository, parent, child)
);
CREATE TABLE supertype (
  id          INTEGER PRIMARY KEY,
  class       INTEGER NOT NULL,
  supertype   INTEGER NOT NULL,
  repository  INTEGER NOT NULL,
  time        INTEGER NOT NULL,
  UNIQUE (repository, class, supertype)
);
CREATE TABLE binds (
  id          INTEGER PRIMARY KEY,
  node        INTEGER NOT NULL,
  type        INTEGER NOT NULL,
  repository  INTEGER NOT NULL,
  time        INTEGER NOT NULL,
  UNIQUE (repository, node, type)
);
CREATE TABLE type_edge (
  id          INTEGER PRIMARY KEY,
  parent      INTEGER NOT NULL,
  child       INTEGER NOT NULL,
  kind        TEXT    NOT NULL,
  time        INTEGER NOT NULL,
  UNIQUE (parent, child, kind)
);
CREATE TABLE step (
  id          INTEGER PRIMARY KEY,
  repository  INTEGER NOT NULL,
  parent      INTEGER,
  kind        TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  total       INTEGER,
  started     INTEGER NOT NULL,
  ended       INTEGER,
  outcome     TEXT
);
CREATE INDEX step_ended ON step (ended);
CREATE INDEX step_repository ON step (repository);
`;
/** The first 8 bytes of the SHA-256 of an identity string, read as a signed big-endian integer. */
function identityOf(identityString) {
	return createHash("sha256").update(identityString, "utf8").digest().readBigInt64BE(0);
}
/** A type's identity string. It has no repository, so every repository shares the type's node. */
function typeIdentity(fullyQualifiedName) {
	return `type:${fullyQualifiedName}`;
}
/** A type's method's identity string, with its parameter types written as for a method. */
function typeMethodIdentity(typeName, name, parameterTypes) {
	return `type_method:${typeName}:${name}(${parameterTypes.join(",")})`;
}
/** A type's field's identity string. */
function typeFieldIdentity(typeName, name) {
	return `type_field:${typeName}:${name}`;
}
/** A repository's identity string. */
function repositoryIdentity(origin, path, branch, partitionName = null) {
	return `repository:${origin}/${path}@${branch ?? ""}${partitionName ? `#${partitionName}` : ""}`;
}
/**
* Writes a code graph database as CODE_GRAPH_FORMAT.md describes, in WAL mode, committing
* when told. The CLI writes the real one. This one is for tests, fixtures and made-up runs.
*/
var CodeGraphWriter = class {
	path;
	db;
	insertNode;
	findNode;
	insertContains;
	insertSupertype;
	insertBind;
	insertTypeEdge;
	insertRepository;
	setStarted;
	insertStep;
	setStepTotal;
	setStepEnd;
	ids = /* @__PURE__ */ new Map();
	open = false;
	nextRepository = 1;
	/** Creates the database in a run directory, replacing one that is there. */
	constructor(runDirectory, run) {
		mkdirSync(runDirectory, { recursive: true });
		this.path = join(runDirectory, "code-graph.db");
		for (const suffix of [
			"",
			"-wal",
			"-shm"
		]) rmSync(this.path + suffix, { force: true });
		this.db = new DatabaseSync(this.path);
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA synchronous = NORMAL");
		this.db.exec(SCHEMA);
		this.db.prepare("INSERT INTO run (version, command, id, started, ended) VALUES (1, ?, ?, ?, NULL)").run(run.command ?? "build", run.id, run.started);
		this.insertNode = this.db.prepare("INSERT INTO node (identity, kind, name, language, class_kind, parameters) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (identity) DO NOTHING");
		this.findNode = this.db.prepare("SELECT id FROM node WHERE identity = ?");
		this.insertContains = this.db.prepare("INSERT OR IGNORE INTO contains (parent, child, repository, time) VALUES (?, ?, ?, ?)");
		this.insertSupertype = this.db.prepare("INSERT OR IGNORE INTO supertype (class, supertype, repository, time) VALUES (?, ?, ?, ?)");
		this.insertBind = this.db.prepare("INSERT OR IGNORE INTO binds (node, type, repository, time) VALUES (?, ?, ?, ?)");
		this.insertTypeEdge = this.db.prepare("INSERT OR IGNORE INTO type_edge (parent, child, kind, time) VALUES (?, ?, ?, ?)");
		this.insertRepository = this.db.prepare("INSERT INTO repository (id, node, origin, path, branch, partition_name, started) VALUES (?, ?, ?, ?, ?, ?, NULL)");
		this.setStarted = this.db.prepare("UPDATE repository SET started = ? WHERE id = ?");
		this.insertStep = this.db.prepare("INSERT INTO step (repository, parent, kind, name, total, started, ended, outcome) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)");
		this.setStepTotal = this.db.prepare("UPDATE step SET total = ? WHERE id = ? AND ended IS NULL");
		this.setStepEnd = this.db.prepare("UPDATE step SET ended = ?, outcome = ? WHERE id = ? AND ended IS NULL");
	}
	/** Adds a repository row and its node. Returns the repository's id and node id. */
	repository(spec) {
		this.begin();
		const partition = spec.partitionName ?? null;
		const node = this.node(repositoryIdentity(spec.origin, spec.path, spec.branch, partition), "repository", spec.path);
		const id = this.nextRepository++;
		this.insertRepository.run(id, node, spec.origin, spec.path, spec.branch, partition);
		return {
			id,
			node
		};
	}
	/** Records when a repository's build started, in milliseconds since the run started. */
	start(repository, started) {
		this.begin();
		this.setStarted.run(started, repository);
	}
	/** Adds a node, or finds the one with the same identity. Returns its id. */
	node(identityString, kind, name, details = {}) {
		const known = this.ids.get(identityString);
		if (known !== void 0) return known;
		this.begin();
		const identity = identityOf(identityString);
		this.insertNode.run(identity, kind, name, details.language ?? null, details.classKind ?? null, details.parameters ?? null);
		const row = this.findNode.get(identity);
		this.ids.set(identityString, row.id);
		return row.id;
	}
	contains(parent, child, repository, time) {
		this.begin();
		this.insertContains.run(parent, child, repository, Math.round(time));
	}
	supertype(classNode, supertypeNode, repository, time) {
		this.begin();
		this.insertSupertype.run(classNode, supertypeNode, repository, Math.round(time));
	}
	/** Adds a type node, or finds the one every repository shares. Returns its id. */
	type(fullyQualifiedName, classKind = null) {
		return this.node(typeIdentity(fullyQualifiedName), "type", fullyQualifiedName, { classKind });
	}
	/** A file's code refers to a type, or a class declares it. */
	bind(node, type, repository, time) {
		this.begin();
		this.insertBind.run(node, type, repository, Math.round(time));
	}
	/** Adds a type's method, or finds the one every repository shares. Returns its id. */
	typeMethod(typeName, name, parameterTypes) {
		return this.node(typeMethodIdentity(typeName, name, parameterTypes), "type_method", name, { parameters: parameterTypes.length });
	}
	/** Adds a type's field, or finds the one every repository shares. Returns its id. */
	typeField(typeName, name) {
		return this.node(typeFieldIdentity(typeName, name), "type_field", name);
	}
	/** One step of the walk from the types a file binds. The first build to find it sets its time. */
	typeEdge(parent, child, kind, time) {
		this.begin();
		this.insertTypeEdge.run(parent, child, kind, Math.round(time));
	}
	/** Starts a step. Returns its id. */
	step(start) {
		this.begin();
		const result = this.insertStep.run(start.repository, start.parent ?? null, start.kind, start.name, start.total ?? null, Math.round(start.started));
		return Number(result.lastInsertRowid);
	}
	/** Sets how many steps a step holds, while it is open. */
	stepTotal(id, total) {
		this.begin();
		this.setStepTotal.run(total, id);
	}
	/** Ends a step, once. */
	endStep(id, ended, outcome) {
		this.begin();
		this.setStepEnd.run(Math.round(ended), outcome, id);
	}
	/** Commits what was written since the last commit. */
	commit() {
		if (this.open) {
			this.db.exec("COMMIT");
			this.open = false;
		}
	}
	/** Sets run.ended, checkpoints the WAL and closes, as the CLI does at the end of a run. */
	end(ended) {
		this.begin();
		this.db.prepare("UPDATE run SET ended = ?").run(ended);
		this.commit();
		this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		this.db.close();
	}
	/** Closes without ending the run, as a crash would. */
	close() {
		this.commit();
		this.db.close();
	}
	begin() {
		if (!this.open) {
			this.db.exec("BEGIN");
			this.open = true;
		}
	}
};
/** trace.csv's header, as the CLI writes it. */
var TRACE_HEADER = [
	"origin",
	"path",
	"branch",
	"developer",
	"cliVersion",
	"syncOutcome",
	"syncCloneUri",
	"syncLstDownloadUri",
	"syncStartTime",
	"syncEndTime",
	"syncLog",
	"syncChangeset",
	"syncElapsedTimeMs",
	"buildOutcome",
	"buildFailureCategory",
	"buildFailureException",
	"buildFailureReason",
	"buildFailureStep",
	"buildStartTime",
	"buildEndTime",
	"buildLog",
	"buildId",
	"buildDependencyResolutionTimeMs",
	"buildChangeset",
	"buildTool",
	"buildToolVersion",
	"buildJdk",
	"buildMavenVersion",
	"buildGradleVersion",
	"buildBazelVersion",
	"buildDotnetVersion",
	"buildGoVersion",
	"buildPythonVersion",
	"buildNodeVersion",
	"buildOsName",
	"buildOsVersion",
	"buildOsEol",
	"buildGitAutocrlf",
	"buildGitEol",
	"buildSourceFileCount",
	"buildLineCount",
	"buildParseErrorCount",
	"buildWeight",
	"buildMaxWeight",
	"buildMaxWeightSourceFile",
	"buildCliVersion",
	"buildElapsedTimeMs",
	"organization"
];
/** Writes one row of trace.csv text, with its line ending. */
function traceRowText(values) {
	return `${TRACE_HEADER.map((column) => csvField(values[column])).join(",")}\n`;
}
/** Appends a row to a run's trace.csv, writing the header first when the file is new. */
function appendTraceRow(tracePath, values) {
	const header = existsSync(tracePath) ? "" : `${TRACE_HEADER.join(",")}\n`;
	appendFileSync(tracePath, header + traceRowText(values));
}
// src/node/simulate.ts
var LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** A command id the way the CLI makes one: the time in UTC, then five letters. */
function commandId(time = Date.now()) {
	const d = new Date(time);
	const two = (n) => String(n).padStart(2, "0");
	let tail = "";
	for (let k = 0; k < 5; k++) tail += LETTERS[Math.floor(Math.random() * 52)];
	return `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}-${tail}`;
}
/** Writes a made-up run into a run directory as a build would, a piece at a time. */
var Simulation = class {
	run;
	directory;
	writer;
	started;
	scale;
	repositories = [];
	building = /* @__PURE__ */ new Map();
	typeNodes = /* @__PURE__ */ new WeakMap();
	nextStart = 0;
	finished = false;
	constructor(directory, options, started, scale, id) {
		this.run = new SyntheticRun(options);
		this.directory = directory;
		this.started = started;
		this.scale = scale;
		this.writer = new CodeGraphWriter(directory, {
			command: "build",
			id,
			started
		});
		for (const repo of this.run.repositories) this.repositories.push(this.writer.repository({
			origin: repo.origin,
			path: repo.path,
			branch: repo.branch
		}));
		this.writer.commit();
	}
	/** Milliseconds since the run started, as the database writes them. */
	at(time) {
		return Math.round(time * this.scale);
	}
	/** A type space node's id, written the first time any repository's walk names it. */
	typeSpaceNode(tree, identity) {
		let byIdentity = this.typeNodes.get(tree);
		if (!byIdentity) {
			byIdentity = new Map(tree.typeNodes.map((n) => [n.identity, n]));
			this.typeNodes.set(tree, byIdentity);
		}
		const n = byIdentity.get(identity);
		return this.writer.node(identity, n?.kind ?? "type", n?.name ?? identity, {
			classKind: n?.classKind ?? null,
			parameters: n?.parameters ?? null
		});
	}
	/** Writes everything up to a time on the made-up run's clock, and commits. */
	advanceTo(time) {
		if (this.finished) return;
		const repos = this.run.repositories;
		while (this.nextStart < repos.length && repos[this.nextStart].start <= time) {
			const repo = repos[this.nextStart];
			const { id, node } = this.repositories[repo.index];
			this.writer.start(id, this.at(repo.start));
			const idOf = /* @__PURE__ */ new Map();
			idOf.set(repo.identity, node);
			const tree = this.run.tree(repo.index);
			this.building.set(repo.index, {
				index: repo.index,
				tree,
				idOf,
				next: 0,
				nextSupertype: 0,
				nextBind: 0,
				nextTypeEdge: 0,
				nextStep: 0,
				stepIds: new Array(tree.steps.length).fill(0),
				open: [],
				totalWritten: new Uint8Array(tree.steps.length)
			});
			this.nextStart++;
		}
		const ended = [];
		for (const b of this.building.values()) {
			const repo = repos[b.index];
			const { id, node } = this.repositories[b.index];
			this.writeSteps(b, id, time);
			const decls = b.tree.declarations;
			while (b.next < decls.length && decls[b.next].time <= time) {
				const d = decls[b.next++];
				const child = this.writer.node(d.identity, d.kind, d.name, {
					language: d.language,
					classKind: d.classKind,
					parameters: d.parameters
				});
				b.idOf.set(d.identity, child);
				this.writer.contains(b.idOf.get(d.parent) ?? node, child, id, this.at(d.time));
			}
			const supers = b.tree.supertypes;
			while (b.nextSupertype < supers.length && supers[b.nextSupertype].time <= time) {
				const st = supers[b.nextSupertype++];
				const cls = b.idOf.get(st.class);
				if (cls === void 0) continue;
				const target = this.writer.node(st.supertype, "class", st.supertypeName, { classKind: st.supertypeName.endsWith("Repository") ? "interface" : "class" });
				this.writer.supertype(cls, target, id, this.at(st.time));
			}
			const binds = b.tree.binds;
			while (b.nextBind < binds.length && binds[b.nextBind].time <= time) {
				const bind = binds[b.nextBind++];
				const node = b.idOf.get(bind.node);
				if (node !== void 0) {
					const type = this.writer.type(bind.type, bind.kind);
					this.writer.bind(node, type, id, this.at(bind.time));
				}
			}
			const edges = b.tree.typeEdges;
			while (b.nextTypeEdge < edges.length && edges[b.nextTypeEdge].time <= time) {
				const e = edges[b.nextTypeEdge++];
				this.writer.typeEdge(this.typeSpaceNode(b.tree, e.parent), this.typeSpaceNode(b.tree, e.child), e.kind, this.at(e.time));
			}
			if (repo.end <= time) ended.push(b.index);
		}
		this.writer.commit();
		for (const index of ended) {
			const b = this.building.get(index);
			this.building.delete(index);
			const repo = repos[index];
			appendTraceRow(join(this.directory, "trace.csv"), {
				origin: repo.origin,
				path: repo.path,
				branch: repo.branch,
				developer: "synthetic",
				cliVersion: "0.0.0-synthetic",
				syncOutcome: "Succeeded",
				buildOutcome: repo.outcome,
				buildFailureReason: repo.failureReason,
				buildStartTime: new Date(this.started + this.at(repo.start)).toISOString(),
				buildEndTime: new Date(this.started + this.at(repo.end)).toISOString(),
				buildSourceFileCount: b.tree.files,
				buildLineCount: b.tree.lines,
				buildParseErrorCount: 0,
				buildElapsedTimeMs: this.at(repo.end) - this.at(repo.start),
				organization: "ε"
			});
		}
	}
	/** Writes the steps that started by a time, and the totals and ends that came since. */
	writeSteps(b, repository, time) {
		const plan = b.tree.steps;
		while (b.nextStep < plan.length && plan[b.nextStep].started <= time) {
			const k = b.nextStep++;
			const st = plan[k];
			const totalKnown = st.total !== null && (st.ended <= time || st.totalAt !== null && st.totalAt <= time);
			b.stepIds[k] = this.writer.step({
				repository,
				parent: st.parent < 0 ? null : b.stepIds[st.parent],
				kind: st.kind,
				name: st.name,
				total: totalKnown ? st.total : null,
				started: this.at(st.started)
			});
			b.totalWritten[k] = totalKnown ? 1 : 0;
			b.open.push(k);
		}
		const still = [];
		for (const k of b.open) {
			const st = plan[k];
			if (st.total !== null && !b.totalWritten[k] && (st.ended <= time || st.totalAt !== null && st.totalAt <= time)) {
				b.totalWritten[k] = 1;
				this.writer.stepTotal(b.stepIds[k], st.total);
			}
			if (st.ended <= time) this.writer.endStep(b.stepIds[k], this.at(st.ended), st.outcome);
			else still.push(k);
		}
		b.open = still;
	}
	/** Writes the rest and ends the run. */
	finish() {
		if (this.finished) return;
		this.advanceTo(this.run.duration);
		this.finished = true;
		this.writer.end(this.started + this.at(this.run.duration));
	}
	/** Stops writing without ending the run, as a crash would. */
	abandon() {
		if (!this.finished) {
			this.finished = true;
			this.writer.close();
		}
	}
};
/**
* Writes a whole made-up run into a directory at once, with the made-up run's own timing in
* its time columns. Use it to make fixtures for ReplaySource.
*/
function writeSyntheticRun(directory, options) {
	const started = options.started ?? SYNTHETIC_START;
	const simulation = new Simulation(directory, options, started, 1, commandId(started));
	simulation.finish();
	return simulation.run;
}
/**
* Writes a made-up run into a new run directory under a working set's .moderne/build, as a
* build would, as time passes. A viewer can follow it like a real build.
*/
function simulateRun(workingSet, options) {
	const speed = options.speed ?? 1;
	const started = Date.now();
	const id = commandId(started);
	const directory = join(workingSet, ".moderne", "build", id);
	const simulation = new Simulation(directory, options, started, 1 / speed, id);
	let timer;
	let resolveDone = () => void 0;
	const done = new Promise((resolve) => {
		resolveDone = resolve;
	});
	const tick = () => {
		const time = (Date.now() - started) * speed;
		if (time >= simulation.run.duration) {
			clearInterval(timer);
			simulation.finish();
			resolveDone();
		} else simulation.advanceTo(time);
	};
	timer = setInterval(tick, options.commitEvery ?? 250);
	return {
		directory,
		done,
		stop: () => {
			clearInterval(timer);
			simulation.abandon();
			resolveDone();
		}
	};
}
// src/wire.ts
var KIND_CODES = new Map(NODE_KINDS.map((k, i) => [k, i]));
var LANGUAGE_CODES = new Map(LANGUAGES.map((l, i) => [l, i]));
var CLASS_KIND_CODES = new Map(CLASS_KINDS.map((k, i) => [k, i]));
function languageCode(language) {
	return language === null ? -1 : LANGUAGE_CODES.get(language) ?? -1;
}
var STEP_KIND_CODES = new Map(STEP_KINDS.map((k, i) => [k, i]));
var TYPE_EDGE_KIND_CODES = new Map(TYPE_EDGE_KINDS.map((k, i) => [k, i]));
var STEP_OUTCOME_CODES = new Map(STEP_OUTCOMES.map((o, i) => [o, i]));
function outcomeCode(outcome) {
	return outcome === null ? null : STEP_OUTCOME_CODES.get(outcome) ?? null;
}
/** Writes a batch in its wire form. */
function encodeBatch(batch) {
	const wire = { v: 1 };
	if (batch.reset) wire.reset = 1;
	if (batch.catchUp) wire.catchUp = 1;
	if (batch.run) {
		const r = batch.run;
		wire.run = [
			r.version,
			r.command,
			r.id,
			r.started,
			r.ended
		];
	}
	if (batch.nodes?.length) wire.n = batch.nodes.map((n) => [
		n.id,
		n.identity,
		KIND_CODES.get(n.kind) ?? 0,
		n.name,
		languageCode(n.language),
		n.classKind === null ? -1 : CLASS_KIND_CODES.get(n.classKind) ?? -1,
		n.parameters
	]);
	if (batch.repositories?.length) wire.r = batch.repositories.map((r) => [
		r.id,
		r.node,
		r.origin,
		r.path,
		r.branch,
		r.partitionName,
		r.started
	]);
	if (batch.starts?.length) {
		const s = [];
		for (const start of batch.starts) s.push(start.id, start.started);
		wire.s = s;
	}
	if (batch.steps?.length) wire.st = batch.steps.map((step) => [
		step.id,
		step.repository,
		step.parent,
		STEP_KIND_CODES.get(step.kind) ?? 1,
		step.name,
		step.total,
		step.started,
		step.ended,
		outcomeCode(step.outcome)
	]);
	if (batch.stepUpdates?.length) {
		const su = [];
		for (const u of batch.stepUpdates) su.push(u.id, u.total, u.ended, outcomeCode(u.outcome));
		wire.su = su;
	}
	if (batch.contains?.length) {
		const c = [];
		for (const row of batch.contains) c.push(row.id, row.parent, row.child, row.repository, row.time);
		wire.c = c;
	}
	if (batch.supertypes?.length) {
		const t = [];
		for (const row of batch.supertypes) t.push(row.id, row.class, row.supertype, row.repository, row.time);
		wire.t = t;
	}
	if (batch.binds?.length) {
		const b = [];
		for (const row of batch.binds) b.push(row.id, row.node, row.type, row.repository, row.time);
		wire.b = b;
	}
	if (batch.gatheredBinds?.length) {
		const gb = [];
		for (const row of batch.gatheredBinds) gb.push(row.node, row.type, row.repository, row.time, row.weight, row.declares ? 1 : 0);
		wire.gb = gb;
	}
	if (batch.firstBinds?.length) {
		const fb = [];
		for (const row of batch.firstBinds) fb.push(row.id, row.node, row.type, row.repository, row.time, row.declares ? 1 : 0);
		wire.fb = fb;
	}
	if (batch.typeEdges?.length) {
		const te = [];
		for (const row of batch.typeEdges) te.push(row.id, row.parent, row.child, TYPE_EDGE_KIND_CODES.get(row.kind) ?? 0, row.time);
		wire.te = te;
	}
	if (batch.outcomes?.length) wire.o = batch.outcomes.map((o) => [
		o.origin,
		o.path,
		o.branch,
		o.partitionName,
		o.buildOutcome,
		o.buildFailureReason,
		o.buildStartTime,
		o.buildEndTime,
		o.buildSourceFileCount,
		o.buildLineCount
	]);
	if (batch.sizeHints?.length) {
		const h = [];
		for (const hint of batch.sizeHints) h.push(hint.repository, hint.node, hint.children, languageCode(hint.language));
		wire.h = h;
	}
	if (batch.packageLevel?.length) wire.p = batch.packageLevel;
	if (batch.wholeTrees?.length) wire.w = batch.wholeTrees;
	if (batch.ended !== void 0) wire.e = batch.ended;
	return wire;
}
// src/node/sse.ts
/** Milliseconds a stream waits after a read fails before it opens the database again. */
var RETRY_AFTER_ERROR = 500;
/** Writes an event id: the run's id, then the reader's cursor. */
function eventId(runId, cursor) {
	const c = cursor;
	return `${encodeURIComponent(runId)}~${c.node}.${c.contains}.${c.supertype}.${c.repository}.${c.started}.${c.trace}.${c.step}.${c.stepEnded}.${c.binds}.${c.typeEdge}`;
}
/**
* Reads an event id. Returns null for one this version didn't write. An id from before steps
* has no step cursor, so the stream sends the run's steps from the start. One from before
* binds sends the binds and type edges from the start.
*/
function parseEventId(id) {
	if (!id) return null;
	const tilde = id.lastIndexOf("~");
	if (tilde < 0) return null;
	const numbers = id.slice(tilde + 1).split(".").map(Number);
	if (numbers.length !== 6 && numbers.length !== 8 && numbers.length !== 10 || numbers.some((n) => !Number.isFinite(n))) return null;
	const [node, contains, supertype, repository, started, trace, step = 0, stepEnded = 0, binds = 0, typeEdge = 0] = numbers;
	return {
		runId: decodeURIComponent(id.slice(0, tilde)),
		cursor: {
			node,
			contains,
			supertype,
			repository,
			started,
			trace,
			step,
			stepEnded,
			binds,
			typeEdge
		}
	};
}
/**
* Splits a big batch into smaller ones that keep its order: nodes before the rows that name
* them, repositories before their steps, steps before their updates, and the closing fields
* last. Only the first keeps `reset`.
*/
function splitBatch(batch, chunk) {
	const parts = [];
	const base = (first) => {
		const b = {};
		if (batch.catchUp) b.catchUp = true;
		if (first && batch.reset) b.reset = true;
		return b;
	};
	const head = base(true);
	if (batch.run) head.run = batch.run;
	parts.push(head);
	for (const key of [
		"nodes",
		"repositories",
		"starts",
		"steps",
		"stepUpdates",
		"contains",
		"supertypes",
		"binds",
		"gatheredBinds",
		"firstBinds",
		"typeEdges",
		"outcomes",
		"sizeHints"
	]) {
		const list = batch[key];
		if (!list?.length) continue;
		for (let k = 0; k < list.length; k += chunk) {
			const part = parts.length === 1 && !parts[0][key] ? parts[0] : base(false);
			part[key] = list.slice(k, k + chunk);
			if (part !== parts[0]) parts.push(part);
		}
	}
	const tail = parts[parts.length - 1];
	if (batch.packageLevel?.length) tail.packageLevel = batch.packageLevel;
	if (batch.wholeTrees?.length) tail.wholeTrees = batch.wholeTrees;
	if (batch.ended !== void 0) tail.ended = batch.ended;
	return parts;
}
/**
* Streams a run to a browser as server-sent events. Each event's data is a JSON WireBatch.
* A new stream starts with the run, its repositories and their outcomes, and the trees still
* building. The page asks for other trees as it draws them. Then the stream sends what is
* new as the build writes it. Each event has an id, so a browser that reconnects resumes
* where it was.
*/
async function streamEvents(res, options) {
	const interval = options.interval ?? 250;
	const keepAlive = options.keepAlive ?? 15e3;
	const chunk = options.chunk ?? 5e3;
	const abort = new AbortController();
	const stop = () => abort.abort();
	res.on("close", stop);
	options.signal?.addEventListener("abort", stop, { once: true });
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no"
	});
	res.write("retry: 2000\n\n");
	let lastWrite = Date.now();
	const write = async (text) => {
		lastWrite = Date.now();
		if (!res.write(text)) await new Promise((resolve) => {
			const done = () => {
				res.off("drain", done);
				abort.signal.removeEventListener("abort", done);
				resolve();
			};
			res.on("drain", done);
			abort.signal.addEventListener("abort", done, { once: true });
		});
	};
	const send = async (batch, id) => {
		const parts = splitBatch(batch, chunk);
		for (let k = 0; k < parts.length && !abort.signal.aborted; k++) {
			const idLine = k === parts.length - 1 && id ? `id: ${id}\n` : "";
			await write(`${idLine}data: ${JSON.stringify(encodeBatch(parts[k]))}\n\n`);
		}
	};
	const resolveRun = typeof options.run === "function" ? options.run : () => options.run;
	let resume = parseEventId(options.lastEventId);
	let directory = null;
	let reader = null;
	let fresh = true;
	try {
		while (!abort.signal.aborted) {
			const latest = resolveRun();
			if (latest && latest !== directory) {
				reader?.close();
				directory = latest;
				reader = new CodeGraphReader(directory, resume ? { cursor: resume.cursor } : {});
				fresh = !resume;
			}
			try {
				if (reader && fresh && reader.hasDatabase) {
					const overview = await reader.overviewInSteps(async () => {
						await new Promise((resolve) => setImmediate(resolve));
						if (abort.signal.aborted) throw new Error("The stream closed.");
					});
					await send(overview, overview.run ? eventId(overview.run.id, reader.cursor) : null);
					fresh = false;
					resume = null;
				} else if (reader && !fresh) {
					const batch = reader.poll();
					const run = reader.runRecord;
					if (resume && run && run.id !== resume.runId) {
						reader.close();
						reader = new CodeGraphReader(directory);
						resume = null;
						fresh = true;
						continue;
					}
					resume = null;
					if (batch) await send(batch, run ? eventId(run.id, reader.cursor) : null);
				}
			} catch {
				if (abort.signal.aborted) break;
				reader?.close();
				reader = directory ? new CodeGraphReader(directory) : null;
				resume = null;
				fresh = true;
				await sleep(Math.max(interval, RETRY_AFTER_ERROR), abort.signal);
				continue;
			}
			if (Date.now() - lastWrite > keepAlive) await write(": still here\n\n");
			if (!reader?.behind) await sleep(interval, abort.signal);
		}
	} finally {
		reader?.close();
		res.off("close", stop);
		options.signal?.removeEventListener("abort", stop);
		if (!res.writableEnded) res.end();
	}
}
/** Ids in a query parameter, as `1,2,3`. */
function idList(value) {
	return (value ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
}
/**
* Serves a run to a page over HTTP. Hand it each request. It answers the ones under its base
* path and returns false for the rest.
*
* - `GET <base>/events`: the run as server-sent events. A page that opens a new stream to
*   carry on from an event can name it with `?lastEventId=<id>`, as the Last-Event-ID header would.
* - `GET <base>/detail?repository=<id>`: one repository's whole tree.
* - `GET <base>/packages?repositories=<id>,<id>`: repositories' trees down to package level.
* - `GET <base>/nodes?ids=<id>,<id>`: node rows.
* - `GET <base>/recording`: the whole run in one batch, for ReplaySource.
*
* The requests beside the stream can name the run they are for with `&run=<run id>`. They are
* answered from that run, or with 409 when it is gone, so a page never gets another run's nodes.
*/
function createCodeGraphHandler(options) {
	const base = (options.base ?? "/code-graph").replace(/\/$/, "");
	const resolveRun = () => options.run ?? (options.workingSet ? findLatestRun(options.workingSet) : null);
	const json = (res, status, body) => {
		res.writeHead(status, {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-cache"
		});
		res.end(JSON.stringify(body));
	};
	/** The run directories to look in for a run: the newest, then the one named for it. */
	const candidates = (runId) => {
		const latest = resolveRun();
		const out = latest ? [latest] : [];
		if (runId && options.workingSet && /^[\w.-]+$/.test(runId)) {
			const named = join(options.workingSet, ".moderne", "build", runId);
			if (named !== latest && existsSync(join(named, "code-graph.db"))) out.push(named);
		}
		return out;
	};
	const withReader = async (res, url, read) => {
		const runId = url.searchParams.get("run");
		const directories = candidates(runId);
		if (directories.length === 0) {
			json(res, 404, { message: "There is no run with a code graph yet." });
			return;
		}
		for (const directory of directories) {
			const reader = new CodeGraphReader(directory);
			try {
				if (runId && reader.runId() !== runId) continue;
				const batch = await read(reader);
				json(res, 200, encodeBatch(batch));
				return;
			} catch (e) {
				if (!res.destroyed && !res.headersSent) json(res, 500, { message: e instanceof Error ? e.message : String(e) });
				return;
			} finally {
				reader.close();
			}
		}
		json(res, 409, { message: "That run is no longer here. A newer run took its place." });
	};
	const pause = (res) => () => new Promise((resolve, reject) => setImmediate(() => res.destroyed ? reject(/* @__PURE__ */ new Error("The request closed.")) : resolve()));
	return (req, res) => {
		if (req.method !== "GET" || !req.url) return false;
		const url = new URL(req.url, "http://localhost");
		if (!url.pathname.startsWith(`${base}/`)) return false;
		switch (url.pathname.slice(base.length + 1)) {
			case "events": {
				const header = req.headers["last-event-id"];
				const lastEventId = (Array.isArray(header) ? header[0] : header) || url.searchParams.get("lastEventId");
				streamEvents(res, {
					run: resolveRun,
					lastEventId,
					interval: options.interval
				}).catch(() => {
					if (!res.writableEnded) res.end();
				});
				return true;
			}
			case "detail": {
				const repository = Number(url.searchParams.get("repository"));
				if (!Number.isInteger(repository) || repository <= 0) {
					json(res, 400, { message: "Ask for a repository by its id." });
					return true;
				}
				withReader(res, url, (reader) => reader.detailInSteps(repository, pause(res)));
				return true;
			}
			case "packages": {
				const repositories = idList(url.searchParams.get("repositories"));
				if (repositories.length === 0 || repositories.length > 1e3) {
					json(res, 400, { message: "Ask for 1 to 1,000 repositories by their ids." });
					return true;
				}
				withReader(res, url, (reader) => reader.packages(repositories));
				return true;
			}
			case "nodes": {
				const ids = idList(url.searchParams.get("ids"));
				withReader(res, url, (reader) => reader.nodes(ids));
				return true;
			}
			case "recording":
				withReader(res, url, (reader) => reader.recording());
				return true;
			default: return false;
		}
	};
}
function sleep(ms, signal) {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		}
		signal.addEventListener("abort", done, { once: true });
	});
}
// src/node/index.ts
/**
* @moderneinc/code-graph/node: reads a run's code-graph.db and trace.csv from another
* process while the build writes them, and serves them to a page. Node 22.13 or later,
* for node:sqlite.
*/
/** Reads a finished run as one batch, for ReplaySource. */
function readRecording(runDirectory) {
	const reader = new CodeGraphReader(runDirectory);
	try {
		return reader.recording();
	} finally {
		reader.close();
	}
}
export { CodeGraphReader, CodeGraphWriter, SCHEMA, TRACE_HEADER, TraceReader, appendTraceRow, commandId, createCodeGraphHandler, eventId, findLatestRun, identityOf, listRuns, parseEventId, readRecording, repositoryIdentity, simulateRun, splitBatch, streamEvents, traceRowText, typeFieldIdentity, typeIdentity, typeMethodIdentity, writeSyntheticRun };

