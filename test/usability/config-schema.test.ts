import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { ConfigService, parseJsonc } from '@kreeya/config'
import { CONFIG_SCHEMA_URL, KreeyaConfigSchema } from '@kreeya/protocol'

const schemaPath = path.resolve(import.meta.dirname, '../../schema/config.schema.json')

type JsonSchema = Record<string, any>

function unwrapZod(schema: any): any {
  let current = schema
  while (current?._def) {
    const typeName = current._def.typeName
    if (typeName === 'ZodDefault' || typeName === 'ZodOptional') {
      current = current._def.innerType
    } else if (typeName === 'ZodEffects') {
      current = current._def.schema
    } else {
      break
    }
  }
  return current
}

function zodJsonType(schema: any): string | undefined {
  const inner = unwrapZod(schema)
  switch (inner?._def?.typeName) {
    case 'ZodString':
    case 'ZodEnum':
      return 'string'
    case 'ZodNumber':
      return inner._def.checks?.some((check: any) => check.kind === 'int')
        ? 'integer'
        : 'number'
    case 'ZodBoolean':
      return 'boolean'
    case 'ZodArray':
      return 'array'
    case 'ZodObject':
    case 'ZodRecord':
      return 'object'
    default:
      return undefined
  }
}

function resolveRef(schema: JsonSchema, root: JsonSchema): JsonSchema {
  if (typeof schema.$ref !== 'string') return schema
  const name = schema.$ref.replace(/^#\/\$defs\//, '')
  return root.$defs[name]
}

function checkField(zodField: any, jsonField: JsonSchema, root: JsonSchema, at: string): void {
  const typeName = zodField._def.typeName
  if (typeName === 'ZodDefault') {
    expect(jsonField.default, `${at} default`).toEqual(zodField._def.defaultValue())
  } else if (typeName === 'ZodOptional') {
    expect(jsonField.default, `${at} default`).toBeUndefined()
  }

  const inner = unwrapZod(zodField)
  const resolved = resolveRef(jsonField, root)
  const expectedType = zodJsonType(inner)
  if (expectedType) {
    expect(resolved.type, `${at} type`).toBe(expectedType)
  }

  if (inner._def.typeName === 'ZodEnum') {
    expect(resolved.enum, `${at} enum`).toEqual(inner._def.values)
  }

  if (inner._def.typeName === 'ZodObject') {
    checkObject(inner, resolved, root, at)
  }

  if (inner._def.typeName === 'ZodArray') {
    const itemType = zodJsonType(inner._def.type)
    if (itemType) {
      expect(resolved.items?.type, `${at}[] type`).toBe(itemType)
    }
  }

  if (inner._def.typeName === 'ZodRecord') {
    const valueType = zodJsonType(inner._def.valueType)
    if (valueType) {
      expect(resolved.additionalProperties?.type, `${at} value type`).toBe(valueType)
    }
  }
}

function checkObject(
  zodObject: any,
  jsonObject: JsonSchema,
  root: JsonSchema,
  at: string,
  extraKeys: string[] = [],
): void {
  const shape = zodObject.shape as Record<string, any>
  const jsonProperties = (jsonObject.properties ?? {}) as Record<string, JsonSchema>
  expect(
    Object.keys(jsonProperties)
      .filter((key) => !extraKeys.includes(key))
      .sort(),
    `${at} properties`,
  ).toEqual(Object.keys(shape).sort())

  for (const [key, field] of Object.entries(shape)) {
    checkField(field, jsonProperties[key], root, `${at}.${key}`)
  }
}

describe('config.json JSON Schema', () => {
  it('is a draft 2020-12 schema that mirrors the runtime Zod shape and defaults', async () => {
    const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8')) as JsonSchema

    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema')
    expect(schema.$id).toBe(CONFIG_SCHEMA_URL)
    expect(typeof schema.$comment).toBe('string')
    expect(schema.$comment.length).toBeGreaterThan(0)
    expect(typeof schema.$defs.security.$comment).toBe('string')
    expect(typeof schema.$defs.preferences.$comment).toBe('string')
    expect(typeof schema.$defs.rootServices.$comment).toBe('string')
    expect(typeof schema.$defs.tools.$comment).toBe('string')
    expect(schema.type).toBe('object')
    expect(schema.additionalProperties).toBe(false)
    expect(schema.properties.$schema.type).toBe('string')
    expect(schema.properties.$schema.format).toBe('uri')

    checkObject(KreeyaConfigSchema, schema, schema, 'config', ['$schema'])
  })

  it('accepts $schema in config.json without changing runtime defaults', () => {
    const parsed = KreeyaConfigSchema.parse({ $schema: CONFIG_SCHEMA_URL })
    expect(parsed.security.timeoutMs).toBe(60_000)
    expect(parsed.preferences.model).toBe('default')
    expect(parsed.rootServices.classifierMode).toBe('enforce')
  })

  it('writes the canonical $schema into config.json and preserves an existing $schema', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-config-schema-home-'))
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-config-schema-repo-'))
    try {
      const ctx = new Context()
      const cfg = new ConfigService(ctx, { kreeyaHome: home })
      await cfg.loadAndStage()

      const globalRes = await cfg.applyConfigPatch('global', {
        preferences: { model: 'openai/gpt-4.1' },
      })
      expect(globalRes.ok).toBe(true)
      const globalWritten = JSON.parse(
        await fs.readFile(path.join(home, 'config.json'), 'utf8'),
      ) as Record<string, any>
      expect(globalWritten.$schema).toBe(CONFIG_SCHEMA_URL)
      expect(globalWritten.preferences.model).toBe('openai/gpt-4.1')

      // A user-supplied schema URL is preserved rather than overwritten.
      await fs.writeFile(
        path.join(home, 'config.json'),
        JSON.stringify({
          $schema: 'https://example.com/custom-config.schema.json',
          preferences: { model: 'openai/gpt-4.1' },
        }),
        'utf8',
      )
      const customRes = await cfg.applyConfigPatch('global', {
        preferences: { model: 'anthropic/claude-sonnet-4' },
      })
      expect(customRes.ok).toBe(true)
      const customWritten = JSON.parse(
        await fs.readFile(path.join(home, 'config.json'), 'utf8'),
      ) as Record<string, any>
      expect(customWritten.$schema).toBe('https://example.com/custom-config.schema.json')

      // Repository-scoped writes get the same $schema treatment.
      await cfg.trustRepo(repo)
      const repoRes = await cfg.applyConfigPatch(
        'repo',
        { preferences: { model: 'google-vertex/gemini-2.5-pro' } },
        repo,
      )
      expect(repoRes.ok).toBe(true)
      const repoWritten = JSON.parse(
        await fs.readFile(path.join(repo, '.kreeya', 'config.json'), 'utf8'),
      ) as Record<string, any>
      expect(repoWritten.$schema).toBe(CONFIG_SCHEMA_URL)
    } finally {
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    }
  })

  it('parses JSONC comments and trailing commas while preserving URLs and /* inside strings', () => {
    const raw = `{
      // Canonical schema URL (must not be stripped by // comment handling)
      "$schema": "${CONFIG_SCHEMA_URL}",
      /* Multi-line collaborator note
         explaining the model setting */
      "preferences": {
        "model": "openai/gpt-4.1", // inline comment
      },
      "security": {
        "hardDeny": ["rm -rf /*",], // /* inside a string stays intact
      },
    }`
    const parsed = parseJsonc(raw) as Record<string, any>
    expect(parsed.$schema).toBe(CONFIG_SCHEMA_URL)
    expect(parsed.preferences.model).toBe('openai/gpt-4.1')
    expect(parsed.security.hardDeny).toEqual(['rm -rf /*'])
  })

  it('loads JSONC comments in both config.json and config.jsonc via ConfigService', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-jsonc-home-'))
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'kreeya-jsonc-repo-'))
    try {
      // Global config as config.jsonc with comments & trailing commas
      await fs.writeFile(
        path.join(home, 'config.jsonc'),
        `{
          // Global host config
          "$schema": "${CONFIG_SCHEMA_URL}",
          "security": {
            "timeoutMs": 45000,
          },
          "preferences": {
            "model": "openai/gpt-4.1",
          },
        }\n`,
        'utf8',
      )

      // Repo overlay as config.json with block comment
      await fs.mkdir(path.join(repo, '.kreeya'), { recursive: true })
      await fs.writeFile(
        path.join(repo, '.kreeya', 'config.json'),
        `{
          /* Tighten timeout for this repo */
          "security": { "timeoutMs": 30000, },
        }\n`,
        'utf8',
      )

      const ctx = new Context()
      const cfg = new ConfigService(ctx, { kreeyaHome: home, repoRoot: repo })
      const res = await cfg.loadAndStage(repo)
      expect(res.ok).toBe(true)
      expect(res.snapshot.config.preferences.model).toBe('openai/gpt-4.1')
      expect(res.snapshot.config.security.timeoutMs).toBe(30_000)
    } finally {
      await fs.rm(home, { recursive: true, force: true })
      await fs.rm(repo, { recursive: true, force: true })
    }
  })
})
