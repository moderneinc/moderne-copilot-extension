// Groups what a recipe run changed into kinds of change, as IntelliJ groups usages, for the changeset canvas's peek. A
// repository's change is the distinct edits it got across all its files, so a kind of change can span several files and
// the same edit in 17 lockfiles counts once.

/**
 * `repositories` is [{ path, files: [{ path, diff }] }], each diff one file's unified diff. Answers
 * [{ label, repositories }], the kind of change that reached the most repositories first. Repositories whose files have
 * no line edits, such as only a move, come last under a null label.
 */
export function kindsOfChange(repositories) {
    const changes = repositories.map((repository) => ({ repository, edits: distinctEdits(repository.files) }));
    let groups = [...grouped(changes.filter((c) => c.edits.length), (c) => keyOf(c.edits)).values()];
    // The same result from different starting points: rack 3.2.4 → 3.2.9 and rack 3.2.8 → 3.2.9.
    groups = merged(groups, (members) => keyOf(members[0].edits.map(({ added }) => ({ removed: [], added }))));
    // The same edit under other names: clear(tags) and clear(fieldsToRemove).
    groups = merged(groups, (members) => keyOf(members[0].edits.map(shapeOf)));
    // Each group reads as the label most groups share among its own, so one change reads the same in every repository.
    const named = groups.map((members) => ({ members, labels: labelsOf(members) }));
    const shared = new Map();
    for (const label of named.flatMap((g) => [...new Set(g.labels)])) {
        shared.set(label, (shared.get(label) ?? 0) + 1);
    }
    const chosen = named.map((g) => ({ members: g.members, label: [...g.labels].sort((a, b) => shared.get(b) - shared.get(a))[0] }));
    // Kinds that read the same are one kind to the reader, and so are moves to one version from several others.
    const kinds = [...grouped(chosen, (g) => versionKey(g.label)).values()]
        .map((same) => ({ label: versionLabel(same.map((g) => g.label)), repositories: same.flatMap((g) => g.members.map((c) => c.repository)) }))
        .sort((a, b) => b.repositories.length - a.repositories.length || filesIn(b) - filesIn(a) || a.label.localeCompare(b.label));
    const unparsed = changes.filter((c) => !c.edits.length).map((c) => c.repository);
    return unparsed.length ? [...kinds, { label: null, repositories: unparsed }] : kinds;
}

/** One file's unified diff as its edits: each hunk's removed and added lines, trimmed, context left out. */
export function editsOf(diff) {
    const edits = [];
    let edit = null;
    for (const line of String(diff ?? "").split(/\r?\n/)) {
        if (line.startsWith("@@")) {
            edit = { removed: [], added: [] };
            edits.push(edit);
        } else if (line.startsWith("diff --git")) {
            edit = null;
        } else if (edit && line.startsWith("-")) {
            edit.removed.push(line.slice(1).trim());
        } else if (edit && line.startsWith("+")) {
            edit.added.push(line.slice(1).trim());
        }
    }
    return edits.filter((e) => e.removed.some(Boolean) || e.added.some(Boolean))
        .map((e) => ({ removed: e.removed.filter(Boolean), added: e.added.filter(Boolean) }));
}

function distinctEdits(files) {
    const edits = new Map();
    for (const file of files ?? []) {
        for (const edit of editsOf(file.diff)) {
            edits.set(JSON.stringify(edit), edit);
        }
    }
    return [...edits.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, edit]) => edit);
}

const keyOf = (edits) => JSON.stringify([...new Set(edits.map((e) => JSON.stringify([e.removed, e.added])))].sort());

function grouped(items, keyFor) {
    const groups = new Map();
    for (const item of items) {
        const key = keyFor(item);
        groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    return groups;
}

function merged(groups, keyFor) {
    return [...grouped(groups, keyFor).values()].map((same) => same.flat());
}

// A dotted name such as ts.tags is one name, so the same edit through a field and through a variable match.
const TOKEN = /\d+(?:\.\d+)*[\w-]*|[A-Za-z_$][\w$-]*(?:\.[A-Za-z_$][\w$-]*)*|\S/g;
const NAME = /^[A-Za-z_$]/;
const LABEL_SIDE = 140; // each side of a label, before it is cut
const SHORT = 8; // a changed part shorter than this on both sides needs the words around it

// An edit with its names numbered in order of first use, so edits that differ only in what things are called match.
// Numbers stay as they are: a version is what a dependency upgrade is about.
function shapeOf(edit) {
    const names = new Map();
    const rename = (line) => (line.match(TOKEN) ?? []).map((token) => {
        if (!NAME.test(token)) {
            return token;
        }
        if (!names.has(token)) {
            names.set(token, `$${names.size}`);
        }
        return names.get(token);
    }).join(" ");
    return { removed: edit.removed.map(rename), added: edit.added.map(rename) };
}

// An edit reads as the first line it replaced: a version as "rack 3.2.x → 3.2.9", code as the part of the line that
// changed. So a lockfile's `addressable (2.8.7)` and the dependency line under it read "addressable 2.8.7 → 2.10.0".
// An edit that doesn't replace line for line reads as its first lines. A repository with several edits has a label for
// each, the shortest first.
function labelsOf(members) {
    const leads = members.map((c) => (c.edits.length === 1 ? replacedLine(c.edits[0]) : null));
    if (leads.every(Boolean)) {
        const label = replacementLabel([...new Set(leads.map((l) => l.removed))], leads[0].added) ?? changedLabel(leads[0].removed, leads[0].added);
        if (label) {
            return [label];
        }
    }
    const labels = members[0].edits.map(replacedLine).filter(Boolean)
        .map((l) => replacementLabel([l.removed], l.added) ?? changedLabel(l.removed, l.added)).filter(Boolean);
    return labels.length ? [...new Set(labels)].sort((a, b) => a.length - b.length) : [sided(members[0].edits[0])];
}

// "addressable 2.8.7 → 2.10.0" and "addressable 2.9.x → 2.10.0" are one move, to 2.10.0.
const VERSION_LABEL = /^(\S.*) (\d[\w.-]*) → (\d[\w.-]*)$/;

function versionKey(label) {
    const m = VERSION_LABEL.exec(label);
    return m ? `${m[1]} → ${m[3]}` : label;
}

function versionLabel(labels) {
    const moves = labels.map((label) => VERSION_LABEL.exec(label));
    if (labels.length === 1 || !moves.every(Boolean)) {
        return labels[0];
    }
    return `${moves[0][1]} ${common(moves.map((m) => m[2]))} → ${moves[0][3]}`;
}

const COMMENT = /^(\/\/|#|\/\*|\*|--)/;

// The first line an edit replaced with another, when it replaces line for line, one that isn't a comment if it can; else
// null.
function replacedLine({ removed, added }) {
    if (!removed.length || removed.length !== added.length) {
        return null;
    }
    const changed = removed.map((line, i) => ({ removed: line, added: added[i] })).filter((l) => l.removed !== l.added);
    return changed.find((l) => !COMMENT.test(l.removed)) ?? changed[0] ?? null;
}

// An edit as its lines, from the first that isn't a comment: a removed `rand.Seed(…)` reads as that, not as the comment
// above it.
function sided({ removed, added }) {
    const code = (lines) => {
        const at = lines.findIndex((line) => !COMMENT.test(line));
        return at > 0 ? lines.slice(at) : lines;
    };
    if (!removed.length || !added.length) {
        return removed.length ? `− ${brief(code(removed))}` : `+ ${brief(code(added))}`;
    }
    return `${brief(code(removed))} → ${brief(code(added))}`;
}

function replacementLabel(removedLines, addedLine) {
    const after = addedLine.match(TOKEN) ?? [];
    const froms = [];
    let subject = null;
    for (const line of removedLines) {
        const before = line.match(TOKEN) ?? [];
        let start = 0;
        while (start < before.length && start < after.length && before[start] === after[start]) {
            start++;
        }
        let end = 0;
        while (end < before.length - start && end < after.length - start
            && before[before.length - 1 - end] === after[after.length - 1 - end]) {
            end++;
        }
        const same = before.slice(0, start).filter((token) => NAME.test(token)).join(" ");
        if (subject !== null && subject !== same) {
            return null;
        }
        subject = same;
        froms.push({ from: before.slice(start, before.length - end).join(""), to: after.slice(start, after.length - end).join("") });
    }
    const to = froms[0].to;
    // Only a version reads well on its own. Any other change reads as its lines, or "dn URI.unescape → (d" would name it.
    if (froms.some((f) => f.to !== to) || !/^\d/.test(to) || froms.some((f) => !/^\d/.test(f.from))) {
        return null;
    }
    return [subject, `${common(froms.map((f) => f.from))} → ${to}`].filter(Boolean).join(" ");
}

// The part of a line that changed, cut at whole tokens from the line as written, so that
// `@dn = URI.unescape(@uri.path)` → `@dn = URI::DEFAULT_PARSER.unescape(@uri.path)` reads
// "URI.unescape → URI::DEFAULT_PARSER.unescape". Null when one side added or removed nothing, which reads better whole.
function changedLabel(removedLine, addedLine) {
    const before = [...removedLine.matchAll(TOKEN)];
    const after = [...addedLine.matchAll(TOKEN)];
    let start = 0;
    while (start < before.length && start < after.length && before[start][0] === after[start][0]) {
        start++;
    }
    let end = 0;
    while (end < before.length - start && end < after.length - start
        && before[before.length - 1 - end][0] === after[after.length - 1 - end][0]) {
        end++;
    }
    // Where the changed part starts and ends in the line as written.
    const span = (tokens) => {
        const [first, last] = [tokens[start], tokens[tokens.length - 1 - end]];
        return first && last && first.index <= last.index ? [first.index, last.index + last[0].length] : null;
    };
    const [was, now] = [span(before), span(after)];
    if (!was || !now) {
        return null;
    }
    let [from, to] = [removedLine.slice(...was), addedLine.slice(...now)];
    // A short change, such as true → false or http → https, says too little alone: it reads as the words it is part of,
    // or as the whole lines when those are short too.
    const word = (line, [at, to]) => {
        const end = line.indexOf(" ", to);
        return line.slice(line.lastIndexOf(" ", at - 1) + 1, end < 0 ? line.length : end);
    };
    if (from.length < SHORT && to.length < SHORT) {
        const [bare, made] = [from, to];
        [from, to] = [word(removedLine, was), word(addedLine, now)];
        if (from.length < SHORT && to.length < SHORT) {
            // Still short, as `InsecureSkipVerify: true,`: it reads as what it sets, "InsecureSkipVerify true → false".
            const subject = before.slice(0, start).map((t) => t[0]).filter((t) => NAME.test(t)).at(-1);
            return subject ? `${subject} ${bare} → ${made}` : `${removedLine} → ${addedLine}`;
        }
    }
    const clip = (text) => (text.length <= LABEL_SIDE ? text : `${text.slice(0, LABEL_SIDE - 2)} …`);
    return `${clip(from)} → ${clip(to)}`;
}

// "3.2.4", "3.2.7" and "3.2.8" read as "3.2.x".
function common(values) {
    const distinct = [...new Set(values)];
    if (distinct.length === 1) {
        return distinct[0];
    }
    let prefix = distinct[0];
    for (const value of distinct) {
        while (!value.startsWith(prefix)) {
            prefix = prefix.slice(0, -1);
        }
    }
    const cut = prefix.lastIndexOf(".");
    return cut > 0 ? `${prefix.slice(0, cut + 1)}x` : "…";
}

function brief(lines) {
    const joined = lines.join(" ");
    return joined.length <= 60 ? joined : `${lines[0].slice(0, 57)} …`;
}

const filesIn = (kind) => kind.repositories.reduce((n, r) => n + (r.files?.length ?? 0), 0);
