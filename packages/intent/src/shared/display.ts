interface SkillDisplay {
  name: string
  description: string
  loadCommand?: string
  type?: string
  why?: string
}

export function printTable(
  headers: Array<string>,
  rows: Array<Array<string>>,
): void {
  const widths = headers.map(
    (h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)) + 2,
  )

  const headerLine = headers.map((h, i) => h.padEnd(widths[i]!)).join('')
  const separator = widths.map((w) => '─'.repeat(w)).join('')

  console.log(headerLine)
  console.log(separator)
  for (const row of rows) {
    console.log(row.map((cell, i) => cell.padEnd(widths[i]!)).join(''))
  }
}

function printSkillLine(
  displayName: string,
  skill: SkillDisplay,
  indent: number,
  opts: { nameWidth: number; showTypes: boolean },
): void {
  const nameStr = ' '.repeat(indent) + displayName
  const padding = ' '.repeat(Math.max(2, opts.nameWidth - nameStr.length))
  const typeCol = opts.showTypes
    ? (skill.type ? `[${skill.type}]` : '').padEnd(14)
    : ''
  console.log(`${nameStr}${padding}${typeCol}${skill.description}`)
  if (skill.loadCommand) {
    console.log(`${' '.repeat(indent + 2)}Load: ${skill.loadCommand}`)
  }
  if (skill.why) {
    console.log(`${' '.repeat(indent + 2)}Why: ${skill.why}`)
  }
}

interface SkillTreeRow {
  displayName: string
  indent: number
  skill: SkillDisplay
}

// The printed tree and the name column width both read these rows, so the
// width always fits the name that is printed: a nested skill whose parent is
// not a skill keeps its full name at the root indent.
function buildSkillTreeRows(skills: Array<SkillDisplay>): Array<SkillTreeRow> {
  const roots: Array<string> = []
  const children = new Map<string, Array<SkillDisplay>>()
  const rows: Array<SkillTreeRow> = []
  const placedSkills = new Set<string>()

  for (const skill of skills) {
    const slashIdx = skill.name.indexOf('/')
    if (slashIdx === -1) {
      roots.push(skill.name)
    } else {
      const parent = skill.name.slice(0, slashIdx)
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent)!.push(skill)
    }
  }

  for (const rootName of roots) {
    const rootSkill = skills.find((s) => s.name === rootName)
    if (!rootSkill) continue

    rows.push({ displayName: rootName, indent: 4, skill: rootSkill })
    placedSkills.add(rootSkill.name)

    for (const sub of children.get(rootName) ?? []) {
      const childName = sub.name.slice(sub.name.indexOf('/') + 1)
      rows.push({ displayName: childName, indent: 6, skill: sub })
      placedSkills.add(sub.name)
    }
  }

  for (const skill of skills) {
    if (placedSkills.has(skill.name)) continue
    rows.push({ displayName: skill.name, indent: 4, skill })
  }

  return rows
}

export function printSkillTree(
  skills: Array<SkillDisplay>,
  opts: { nameWidth: number; showTypes: boolean },
): void {
  const rows = buildSkillTreeRows(skills)
  for (const row of rows) {
    printSkillLine(row.displayName, row.skill, row.indent, opts)
  }
}

export function computeSkillNameWidth(
  allPackageSkills: Array<Array<SkillDisplay>>,
): number {
  let max = 0
  for (const skills of allPackageSkills) {
    const rows = buildSkillTreeRows(skills)
    for (const row of rows) {
      const printedNameLength = row.indent + row.displayName.length
      max = Math.max(max, printedNameLength)
    }
  }
  return max + 2
}
