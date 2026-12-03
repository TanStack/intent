import { describe, expect, it } from 'vitest'
import {
  parseChoiceArguments,
  parseSkillOptions,
} from '../src/core/skill-options.js'

describe('parseSkillOptions', () => {
  it('returns declared options in file order', () => {
    const framework = {
      question: 'Which framework?',
      choices: ['nextjs', 'other'],
      default: 'other',
    }
    const masking = {
      question: 'Use data masking?',
      choices: ['yes', 'no'],
      default: 'no',
    }

    expect(parseSkillOptions(JSON.stringify({ framework, masking }))).toEqual({
      options: [
        ['framework', framework],
        ['masking', masking],
      ],
      errors: [],
    })
  })

  it.each([
    ['text that is not JSON', '{', 'Invalid JSON'],
    ['a root that is not an object', '[]', 'Expected a JSON object of options'],
    [
      'an option that is not an object',
      '{"framework":"nextjs"}',
      'Option "framework": must be an object',
    ],
    [
      'an option without a question',
      '{"framework":{"choices":["a"],"default":"a"}}',
      'Option "framework": "question" must be a non-empty string',
    ],
    [
      'an option with an empty choice',
      '{"framework":{"question":"Which?","choices":["a",""],"default":"a"}}',
      'Option "framework": "choices" must be a non-empty array of non-empty strings',
    ],
    [
      'an option without a default',
      '{"framework":{"question":"Which?","choices":["a"]}}',
      'Option "framework": "default" must be one of "choices"',
    ],
    [
      'a reference for a value that is not a choice',
      '{"framework":{"question":"Which?","choices":["a"],"default":"a","references":{"b":"references/b.md"}}}',
      'Option "framework": "references" names "b", which is not one of "choices"',
    ],
    [
      'a detection entry for a value that is not a choice',
      '{"framework":{"question":"Which?","choices":["a"],"default":"a","detect":{"b":"pkg-b"}}}',
      'Option "framework": "detect" names "b", which is not one of "choices"',
    ],
    [
      'a detection entry that is not a package name',
      '{"framework":{"question":"Which?","choices":["a"],"default":"a","detect":{"a":""}}}',
      'Option "framework": the package for "a" in "detect" must be a non-empty string',
    ],
    [
      'a reference path that leaves the references folder',
      '{"framework":{"question":"Which?","choices":["a"],"default":"a","references":{"a":"references/../a.md"}}}',
      'Option "framework": the reference for "a" must be a references/<name>.md path inside the skill directory',
    ],
  ])('rejects %s', (_case, text, error) => {
    expect(parseSkillOptions(text)).toEqual({ options: [], errors: [error] })
  })
})

describe('parseChoiceArguments', () => {
  const options: Parameters<typeof parseChoiceArguments>[1] = [
    ['framework', { question: 'Which?', choices: ['a', 'b'], default: 'a' }],
  ]

  it('returns each declared choice by option name', () => {
    expect(parseChoiceArguments(['framework=b'], options, 'pkg#skill')).toEqual(
      {
        choices: { framework: 'b' },
        errors: [],
      },
    )
  })

  it('rejects an argument without an equals sign', () => {
    expect(parseChoiceArguments(['framework'], options, 'pkg#skill')).toEqual({
      choices: {},
      errors: ['Invalid choice "framework": expected <option>=<choice>.'],
    })
  })
})
