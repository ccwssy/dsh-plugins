/**
 * A dependency-free reader for the narrow YAML dialect this package's own
 * \`presets/<id>/agent.cordis.yml\` is written in.
 *
 * WHY THIS EXISTS: the host half reads its bundled composition at activation,
 * and a preset package must not depend on anything outside \`@deepseek-ai/*\`.
 * Shipping a small parser keeps the package installable by copy, by link, or
 * from a registry with no dependency tree at all — a bare \`import 'js-yaml'\`
 * resolves only where some transitive dependency happens to be hoisted, which
 * is exactly the hidden prerequisite a portable preset must not have.
 *
 * SUPPORTED SUBSET (everything the shipped composition uses):
 * - a top-level sequence of mappings, nested arbitrarily deep
 * - \`key: scalar\`, \`key:\` followed by an indented block, \`key: [a, b]\`
 * - plain, single-quoted and double-quoted scalars
 * - \`true\` / \`false\` / \`null\` / \`~\` and numeric scalars
 * - literal (\`|\`) and folded (\`>\`) block scalars, with \`-\` and \`+\` chomping
 * - \`!!js <expression>\` preserved as the loader's \`{ __jsExpr }\` node, so a
 *   platform-conditional row works exactly as it does in a profile patch
 * - \`#\` comments and blank lines
 *
 * DELIBERATELY UNSUPPORTED, and rejected with a clear error rather than
 * silently misread: anchors and aliases, multiple documents, flow mappings,
 * and tabs for indentation. A user who needs those edits the composition
 * through a profile patch, which the harness parses with its own full reader.
 */

/** Thrown when a bundled composition is outside the supported subset. */
export class CompositionError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CompositionError'
  }
}

/** Strip a trailing \`# comment\` that is not inside a quoted scalar. */
function stripComment(line) {
  let quote
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if (character === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index)
  }
  return line
}

/**
 * Split a document into significant tokens, keeping each token's line number so
 * a block scalar can still reach the raw lines it spans.
 * @param text - the raw document.
 * @returns the token list.
 * @throws {CompositionError} on tab indentation.
 */
function tokenize(text) {
  const tokens = []
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const expanded = raw.replace(/\t/g, '')
    if (expanded !== raw && raw.trim() !== '') {
      throw new CompositionError(`line ${String(index + 1)}: tabs are not valid indentation`)
    }
    const content = stripComment(raw).trim()
    if (content === '') continue
    tokens.push({
      indent: raw.length - raw.trimStart().length,
      content,
      line: index + 1,
      /** Index into the raw line array, for block scalars. */
      rawIndex: index,
    })
  }
  return tokens
}

/** Split an inline flow sequence body on the commas outside quotes. */
function splitFlow(body) {
  const parts = []
  let current = ''
  let quote
  for (const character of body) {
    if (quote !== undefined) {
      current += character
      if (character === quote) quote = undefined
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      current += character
      continue
    }
    if (character === ',') {
      parts.push(current)
      current = ''
      continue
    }
    current += character
  }
  if (current.trim() !== '') parts.push(current)
  return parts.map(part => part.trim()).filter(part => part !== '')
}

/** Read one scalar, quoted string, flow sequence, or \`!!js\` expression. */
function parseScalar(text, line) {
  const value = text.trim()
  if (value === '') return null
  if (value.startsWith('!!js')) {
    const expression = value.slice(4).trim()
    if (expression === '') throw new CompositionError(`line ${String(line)}: "!!js" needs an expression`)
    return { __jsExpr: expression }
  }
  if (value.startsWith('|') || value.startsWith('>')) {
    throw new CompositionError(`line ${String(line)}: a block scalar indicator needs no inline content`)
  }
  if (value.startsWith('&') || value.startsWith('*')) {
    throw new CompositionError(`line ${String(line)}: anchors and aliases are not supported`)
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new CompositionError(`line ${String(line)}: unterminated inline sequence`)
    return splitFlow(value.slice(1, -1)).map(part => parseScalar(part, line))
  }
  if (value.startsWith('{')) {
    throw new CompositionError(`line ${String(line)}: flow mappings are not supported`)
  }
  if (value.startsWith('"') && value.endsWith('"') && value.length > 1) {
    try {
      return JSON.parse(value)
    } catch {
      throw new CompositionError(`line ${String(line)}: malformed double-quoted scalar`)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length > 1) return value.slice(1, -1).replaceAll("''", "'")
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null' || value === '~') return null
  if (/^-?\d+$/.test(value)) return Number(value)
  if (/^-?\d+\.\d+$/.test(value)) return Number(value)
  return value
}

/**
 * Collect the body of a block scalar and return it with the next token index.
 *
 * Walks the RAW lines, not the token stream: blank lines inside a literal block
 * are content, and a token stream has already dropped them.
 * @param lines - the document's raw lines.
 * @param tokens - the token stream, used to find where the block ends.
 * @param start - index of the first token after the \`key: |\` line.
 * @param parentIndent - indentation of the line that introduced the scalar.
 * @param marker - the indicator and chomping flag, e.g. "|-", ">", "|+".
 * @param line - the introducing line, for diagnostics.
 * @returns the scalar text and the next token index.
 */
function readBlockScalar(lines, tokens, start, parentIndent, marker, line) {
  const style = marker[0]
  const keep = marker.includes('+')
  const strip = marker.includes('-')

  const first = tokens[start]
  if (first === undefined || first.indent <= parentIndent) {
    throw new CompositionError(`line ${String(line)}: block scalar has no body`)
  }
  const bodyIndent = first.indent

  // Find the last raw line still inside the block.
  let index = start
  let endRaw = first.rawIndex
  while (index < tokens.length && tokens[index].indent > parentIndent) {
    if (tokens[index].indent < bodyIndent) break
    endRaw = tokens[index].rawIndex
    index += 1
  }
  if (keep) {
    // "+" keeps trailing blank lines: extend to the end of the run.
    while (endRaw + 1 < lines.length && lines[endRaw + 1].trim() === '') endRaw += 1
  }

  const body = []
  for (let raw = first.rawIndex; raw <= endRaw; raw += 1) {
    const text = lines[raw]
    body.push(text.trim() === '' ? '' : text.slice(Math.min(bodyIndent, text.length - text.trimStart().length)))
  }
  while (body.length > 0 && body.at(-1) === '' && (strip || !keep)) body.pop()

  let text
  if (style === '|') {
    text = body.join('\n')
  } else {
    // Folded: single newlines become spaces; blank lines survive as newlines.
    const folded = []
    for (const entry of body) {
      if (entry === '') folded.push('\n')
      else if (folded.length > 0 && folded.at(-1) !== '\n') folded.push(' ' + entry)
      else folded.push(entry)
    }
    text = folded.join('')
  }
  if (!strip) text += '\n'
  return [text, index]
}

/**
 * Split `key: rest`, or undefined when the content is not a mapping entry.
 *
 * A QUOTED KEY IS UNQUOTED. The scan below already tracks quotes so that a `:`
 * inside a quoted key does not end it, but the key it returned kept the quote
 * characters — so `'.go': go` produced the key `'.go'` (five characters, quotes
 * included) instead of `.go`. That silently breaks any consumer matching on the
 * key text: `dsh-lsp-stdio` looks up file extensions by exact key, so a quoted
 * extension map would match nothing and every LSP query would answer "no
 * provider for this file".
 */
function splitKey(content) {
  let quote
  for (let index = 0; index < content.length; index += 1) {
    const character = content[index]
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if (character === ':' && (index === content.length - 1 || /\s/.test(content[index + 1]))) {
      const raw = content.slice(0, index).trim()
      if (raw === '') return undefined
      return { key: unquoteKey(raw), rest: content.slice(index + 1).trim() }
    }
  }
  return undefined
}

/**
 * Strip one matching pair of quotes from a mapping key.
 *
 * Only an ENCLOSING pair is removed; a key such as `it's` therefore survives
 * untouched. Both quote styles are accepted because YAML allows either.
 * @param raw - the trimmed key text as written.
 * @returns the key without its enclosing quotes.
 */
function unquoteKey(raw) {
  const first = raw[0]
  if ((first === "'" || first === '"') && raw.length >= 2 && raw[raw.length - 1] === first) {
    return raw.slice(1, -1)
  }
  return raw
}

/** Parse the mapping whose entries sit at exactly \`indent\`. */
function parseMapping(state, start, indent, initial) {
  const { tokens } = state
  const map = {}
  let index = start
  const assign = (key, entry, token) => {
    if (entry.rest === '') {
      const child = tokens[index]
      if (child !== undefined && child.indent > indent) {
        const [value, after] = parseBlock(state, index, child.indent)
        map[key] = value
        index = after
      } else {
        map[key] = null
      }
      return
    }
    if (entry.rest.startsWith('|') || entry.rest.startsWith('>')) {
      const [value, after] = readBlockScalar(state.lines, tokens, index, indent, entry.rest, token.line)
      map[key] = value
      index = after
      return
    }
    map[key] = parseScalar(entry.rest, token.line)
  }
  if (initial !== undefined) assign(initial.key, initial, initial.token)
  while (index < tokens.length) {
    const token = tokens[index]
    if (token.indent < indent) break
    if (token.indent > indent) throw new CompositionError(`line ${String(token.line)}: unexpected indentation`)
    if (token.content.startsWith('-')) break
    const entry = splitKey(token.content)
    if (entry === undefined) {
      throw new CompositionError(`line ${String(token.line)}: expected "key: value", found "${token.content}"`)
    }
    index += 1
    assign(entry.key, entry, token)
  }
  return [map, index]
}

/** Parse the sequence whose items sit at exactly \`indent\`. */
function parseSequence(state, start, indent) {
  const { tokens } = state
  const list = []
  let index = start
  while (index < tokens.length) {
    const token = tokens[index]
    if (token.indent !== indent || !token.content.startsWith('-')) break
    const rest = token.content.slice(1).trim()
    index += 1
    if (rest === '') {
      const child = tokens[index]
      if (child === undefined || child.indent <= indent) {
        list.push(null)
        continue
      }
      const [value, after] = parseBlock(state, index, child.indent)
      list.push(value)
      index = after
      continue
    }
    const entry = splitKey(rest)
    if (entry === undefined) {
      list.push(parseScalar(rest, token.line))
      continue
    }
    // A "- key: value" item opens a mapping whose remaining keys align with
    // "key", i.e. two columns past the dash.
    const [value, after] = parseMapping(state, index, indent + (token.indent - indent) + 2, {
      ...entry,
      token: { ...token, line: token.line },
    })
    list.push(value)
    index = after
  }
  return [list, index]
}

/** Parse one block (sequence or mapping) starting at \`indent\`. */
function parseBlock(state, start, indent) {
  const token = state.tokens[start]
  if (token.content.startsWith('-')) return parseSequence(state, start, indent)
  return parseMapping(state, start, indent, undefined)
}

/** Parse a document and require the whole token stream to be consumed. */
function parseDocument(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
  const tokens = tokenize(text)
  if (tokens.length === 0) return []
  const state = { tokens, lines }
  const [value, index] = parseBlock(state, 0, tokens[0].indent)
  if (index < tokens.length) {
    throw new CompositionError(`line ${String(tokens[index].line)}: unexpected content "${tokens[index].content}"`)
  }
  return value
}

/**
 * Parse a composition document into the row list the preset registry expects.
 * @param text - the raw \`agent.cordis.yml\` text.
 * @returns a top-level sequence of plugin rows.
 * @throws {CompositionError} when the document is outside the supported subset.
 */
export function parseComposition(text) {
  const value = parseDocument(text)
  if (!Array.isArray(value)) {
    throw new CompositionError('agent.cordis.yml must be a top-level sequence of plugin rows')
  }
  for (const [index, row] of value.entries()) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new CompositionError(`row ${String(index + 1)} is not a plugin row (expected a mapping with a "name")`)
    }
    if (typeof row.name !== 'string' || row.name === '') {
      throw new CompositionError(`row ${String(index + 1)} names no plugin (a "name" string is required)`)
    }
  }
  return value
}

/**
 * Parse the flat \`preset.yml\` display map.
 * @param text - the raw \`preset.yml\` text.
 * @returns the display fields it declares.
 * @throws {CompositionError} when a field has the wrong shape.
 */
export function parsePresetMetadata(text) {
  const value = parseDocument(text)
  if (value === null || value === undefined) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new CompositionError('preset.yml must be a mapping')
  }
  const metadata = {}
  for (const key of ['name', 'description']) {
    const field = value[key]
    if (field === undefined || field === null) continue
    if (typeof field !== 'string' || field.includes('\n')) {
      throw new CompositionError(`preset.yml: "${key}" must be a single-line string`)
    }
    metadata[key] = field
  }
  if (value.order !== undefined && value.order !== null) {
    if (typeof value.order !== 'number' || !Number.isFinite(value.order)) {
      throw new CompositionError('preset.yml: "order" must be a number')
    }
    metadata.order = value.order
  }
  return metadata
}
