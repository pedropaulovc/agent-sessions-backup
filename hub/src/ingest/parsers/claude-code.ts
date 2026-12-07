import type { JsonlLine } from '../jsonl';
import {
  CAPS,
  cap,
  type NormalizedBlock,
  type NormalizedSession,
  type NormalizedTurn,
  type Role,
  type TurnUsage,
  externalAssetFromImage,
  imageMediaType,
} from '../normalize';

/**
 * Claude Code session JSONL parser.
 *
 * One line = one envelope. Indexable turns come from `user`/`assistant`/`system`
 * lines; `ai-title`/`custom-title` feed session.title; every other type is
 * skip-and-count (the envelope zoo grows between CLI versions — never crash).
 */
export async function parseClaudeCode(
  lines: AsyncIterable<JsonlLine>,
  sessionId: string,
): Promise<NormalizedSession> {
  const session: NormalizedSession = {
    id: sessionId,
    harness: 'claude-code',
    models: [],
    isSidechain: false,
    turns: [],
    stats: { lines: 0, parseErrorLines: 0, skippedLineTypes: {} },
  };
  const models = new Set<string>();
  let aiTitle: string | undefined;
  let customTitle: string | undefined;
  let firstUserText: string | undefined;
  let lastMessageUuid: string | undefined;
  let mainPathAncestry: MainPathAncestry = 'complete';
  // uuid -> parent link, arrival order, and whether the envelope carries Claude Code's `parentUuid`
  // tree key (including explicit `null` roots). Flat Claude Code Cloud exports emit uuids without
  // `parentUuid`, while local transcripts link ordinary messages through metadata envelopes (such as
  // attachments) and compaction boundaries carry the old tail in `logicalParentUuid` with `parentUuid: null`.
  const envelopes = new Map<string, EnvelopeAncestry>();

  for await (const line of lines) {
    session.stats.lines++;
    if (line.kind === 'oversized') {
      session.stats.skippedLineTypes['oversized-line'] =
        (session.stats.skippedLineTypes['oversized-line'] ?? 0) + 1;
      mainPathAncestry = 'incomplete-oversized-line';
      continue;
    }
    if (line.text.trim() === '') continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line.text) as Record<string, unknown>;
    } catch {
      session.stats.parseErrorLines++;
      continue;
    }
    const type = typeof o.type === 'string' ? o.type : '?';
    const envelopeId = str(o.uuid);
    const linking: EnvelopeLinking = Object.hasOwn(o, 'parentUuid') ? 'parent-field' : 'unlinked';
    const ancestryParentId = str(o.logicalParentUuid) ?? str(o.parentUuid);
    if (envelopeId) {
      envelopes.set(envelopeId, {
        parentId: ancestryParentId,
        linking,
        order: session.stats.lines,
      });
    }

    if (type === 'ai-title') {
      aiTitle = str(o.title) ?? aiTitle;
      continue;
    }
    if (type === 'custom-title') {
      customTitle = str(o.title) ?? customTitle;
      continue;
    }
    if (type !== 'user' && type !== 'assistant' && type !== 'system') {
      session.stats.skippedLineTypes[type] = (session.stats.skippedLineTypes[type] ?? 0) + 1;
      continue;
    }

    session.cwd ??= str(o.cwd);
    session.gitBranch ??= str(o.gitBranch);
    session.harnessVersion ??= str(o.version);
    if (o.isSidechain === true) session.isSidechain = true;

    const ts = str(o.timestamp);
    if (ts) {
      if (!session.startedAt || ts < session.startedAt) session.startedAt = ts;
      if (!session.endedAt || ts > session.endedAt) session.endedAt = ts;
    }

    const msg = isObj(o.message) ? o.message : undefined;
    const role: Role = type === 'system' ? 'system' : (str(msg?.role) as Role) ?? (type as Role);

    const turn: NormalizedTurn = {
      index: session.turns.length,
      id: envelopeId,
      parentId: ancestryParentId,
      onMainPath: false, // resolved after the full pass
      role,
      ts,
      blocks: [],
    };
    if (type === 'assistant' && msg) {
      const model = str(msg.model);
      if (model) {
        models.add(model);
        turn.model = model;
      }
      turn.usage = extractUsage(msg, str(o.requestId));
    }

    const content = msg?.content ?? o.content;
    const enclosingDetails = isObj(msg?.details) ? msg.details : isObj(o.details) ? o.details : undefined;
    for (const block of blocksFrom(content, o, line, session.stats, enclosingDetails)) turn.blocks.push(block);

    if (type === 'system' && turn.blocks.length === 0) {
      const text = str(o.content) ?? str(o.summary);
      if (text) {
        const c = cap(text, CAPS.text);
        turn.blocks.push({ type: 'text', text: c.text, truncated: c.truncated, byteStart: line.byteStart, byteLen: line.byteLen });
      }
    }

    if (!firstUserText && role === 'user') {
      const t = turn.blocks.find((b) => b.type === 'text' && b.text);
      if (t?.text && !t.text.startsWith('<')) firstUserText = t.text.slice(0, 120);
    }
    if (type === 'user' || type === 'assistant') lastMessageUuid = turn.id ?? lastMessageUuid;

    if (turn.blocks.length > 0 || turn.usage) session.turns.push(turn);
  }

  markMainPath(session.turns, lastMessageUuid, envelopes, mainPathAncestry);
  session.models = [...models];
  session.primaryModel = session.models[0];
  session.title = customTitle ?? aiTitle ?? firstUserText;
  return session;
}

type MainPathAncestry = 'complete' | 'incomplete-oversized-line';
type EnvelopeLinking = 'parent-field' | 'unlinked';

interface EnvelopeAncestry {
  parentId?: string;
  linking: EnvelopeLinking;
  order: number;
}

function* blocksFrom(
  content: unknown,
  envelope: Record<string, unknown>,
  line: JsonlLine,
  stats: NormalizedSession['stats'],
  enclosingDetails?: Record<string, unknown>,
): Generator<NormalizedBlock> {
  const at = { byteStart: line.byteStart, byteLen: line.byteLen };
  const list: unknown[] =
    typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];

  const toolResultBlocks = list.filter((b) => isObj(b) && b.type === 'tool_result').length;

  for (const raw of list) {
    if (!isObj(raw)) continue;
    switch (raw.type) {
      case 'text': {
        const text = str(raw.text);
        if (!text) break;
        const c = cap(text, CAPS.text);
        yield { type: 'text', text: c.text, truncated: c.truncated, ...at };
        break;
      }
      case 'thinking': {
        const text = str(raw.thinking);
        if (!text) break;
        const c = cap(text, CAPS.thinking);
        yield { type: 'thinking', text: c.text, truncated: c.truncated, ...at };
        break;
      }
      case 'tool_use': {
        const name = str(raw.name) ?? 'tool';
        const c = cap(`${name} ${safeJson(raw.input)}`, CAPS.tool_use);
        yield { type: 'tool_use', text: c.text, truncated: c.truncated, toolName: name, toolUseId: str(raw.id), ...at };
        break;
      }
      case 'tool_result': {
        let text = toolResultText(raw.content);
        if (toolResultBlocks === 1) {
          const fuller = toolUseResultText(envelope.toolUseResult);
          if (fuller && fuller.length > text.length) text = fuller;
        }
        const c = cap(text, CAPS.tool_result);
        yield {
          type: 'tool_result',
          text: c.text,
          truncated: c.truncated,
          toolUseId: str(raw.tool_use_id),
          isError: raw.is_error === true || undefined,
          ...at,
        };
        for (const nested of imageItems(raw.content)) {
          const externalAsset = externalAssetFromImage(nested, enclosingDetails);
          yield {
            type: 'image',
            mediaType: imageMediaType(nested) ?? externalAsset?.mediaType,
            externalAsset,
            ...at,
          };
        }
        break;
      }
      case 'image': {
        const externalAsset = externalAssetFromImage(raw, enclosingDetails);
        yield {
          type: 'image',
          mediaType: imageMediaType(raw) ?? externalAsset?.mediaType,
          externalAsset,
          ...at,
        };
        break;
      }
      case 'document': {
        const source = isObj(raw.source) ? raw.source : undefined;
        yield { type: 'document', mediaType: str(source?.media_type), ...at };
        break;
      }
      default: {
        // Unknown block types (server_tool_use, …): a message whose content is ONLY one of
        // these would otherwise yield no blocks, and the caller drops blockless/usage-less
        // turns entirely — silently disappearing that turn from sessions and FTS. Preserve
        // the raw shape cheaply instead of dropping it.
        const key = `content:${String(raw.type)}`;
        stats.skippedLineTypes[key] = (stats.skippedLineTypes[key] ?? 0) + 1;
        const c = cap(safeJson(raw), CAPS.tool_use);
        yield { type: 'text', text: c.text, truncated: c.truncated, ...at };
        break;
      }
    }
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .filter((p): p is Record<string, unknown> => isObj(p) && p.type === 'text')
    .map((p) => str(p.text) ?? '')
    .join('\n');
}
function imageItems(content: unknown): Record<string, unknown>[] {
  return Array.isArray(content) ? content.filter((part): part is Record<string, unknown> => isObj(part) && part.type === 'image') : [];
}

function toolUseResultText(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === 'string') return v;
  if (isObj(v)) {
    const direct = str(v.stdout) ?? str(v.content) ?? str(v.file && isObj(v.file) ? v.file.content : undefined);
    if (direct) return direct;
    return safeJson(v);
  }
  return safeJson(v);
}

function extractUsage(msg: Record<string, unknown>, requestId?: string): TurnUsage | undefined {
  const u = isObj(msg.usage) ? msg.usage : undefined;
  if (!u) return undefined;
  const cc = isObj(u.cache_creation) ? u.cache_creation : undefined;
  return {
    model: str(msg.model),
    serviceTier: str(u.service_tier),
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheCreation5mTokens: num(cc?.ephemeral_5m_input_tokens) ?? num(u.cache_creation_input_tokens),
    cacheCreation1hTokens: num(cc?.ephemeral_1h_input_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    inferenceGeo: str(u.inference_geo),
    requestId,
  };
}

/**
 * Resolve each turn's main-path membership. Only user/assistant turns carrying both a uuid and
 * Claude Code's `parentUuid` field participate in the branching structure, so only they can be
 * "rewound" (off the main path). System turns, turns with no uuid, and unlinked flat-export turns
 * (no `parentUuid` key) are not branch points and stay on the main path. Among branch candidates,
 * the main path is the parent chain walked back from the last user/assistant message; if that walk
 * stops at an unlinked envelope rather than an explicit `parentUuid: null` root, turns at or before
 * that unlinked boundary also fail open because ancestry cannot cross the unlinked gap.
 */
function markMainPath(
  turns: NormalizedTurn[],
  lastUuid: string | undefined,
  envelopes: Map<string, EnvelopeAncestry>,
  ancestry: MainPathAncestry,
): void {
  // An oversized skipped envelope may be any missing link in the parentUuid chain. Without its uuid and
  // parentUuid, treating retained turns outside the partial chain as abandoned can hide real conversation
  // history. Fail open for this intentionally lossy parse; complete transcripts still get precise branch
  // classification below.
  if (ancestry === 'incomplete-oversized-line') {
    for (const turn of turns) turn.onMainPath = true;
    return;
  }

  const byId = new Map<string, NormalizedTurn>();
  for (const t of turns) if (t.id) byId.set(t.id, t);
  // Walk the FULL parentUuid chain from the last envelope (via the all-envelopes map, so a uuid-bearing tail
  // that yielded no turn — empty/unsupported content — doesn't strand the walk); mark each KEPT turn we pass.
  const onChain = new Set<string>();
  let unlinkedBoundaryOrder: number | undefined;
  let cursor: string | undefined = lastUuid;
  let guard = envelopes.size + 1;
  while (cursor && guard-- > 0) {
    if (byId.has(cursor)) onChain.add(cursor);
    const meta = envelopes.get(cursor);
    if (!meta) break;
    if (!meta.parentId) {
      if (meta.linking === 'unlinked') unlinkedBoundaryOrder = meta.order;
      break;
    }
    cursor = meta.parentId;
  }
  for (const t of turns) {
    const meta = t.id ? envelopes.get(t.id) : undefined;
    const branchCandidate =
      meta !== undefined && meta.linking === 'parent-field' && (t.role === 'user' || t.role === 'assistant');
    const beforeUnlinkedBoundary =
      unlinkedBoundaryOrder !== undefined && meta !== undefined && meta.order <= unlinkedBoundaryOrder;
    t.onMainPath = !branchCandidate || beforeUnlinkedBoundary || onChain.has(t.id!);
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return '';
  }
}
