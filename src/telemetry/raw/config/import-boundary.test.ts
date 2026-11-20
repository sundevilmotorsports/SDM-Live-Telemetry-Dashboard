import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { expect, it } from 'vitest'

const root = realpathSync(dirname(fileURLToPath(import.meta.url)))
const productionPackages = new Set<string>()
const testPackages = new Set(['vitest', 'node:fs', 'node:path', 'node:url', 'node:crypto'])
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/

function inside(base: string, target: string): boolean {
  const location = relative(base, target)
  return !isAbsolute(location) && location !== '..' && !location.startsWith(`..${sep}`)
}

function* files(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(path)
    else yield path
  }
}

function violation(file: string, specifier: string | undefined): string | undefined {
  if (specifier === undefined) return 'Import specifiers must be string literals'
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const target = resolve(dirname(file), specifier)
    if (!inside(root, target)) return `Import escapes the shared folder: ${specifier}`
    // Check physical resolution too, including symlinked files and directories.
    for (const path of [target, ...['.ts', '.tsx', '.js', '.json'].map(ext => target + ext)]) {
      if (existsSync(path) && !inside(root, realpathSync(path))) return `Import escapes the shared folder: ${specifier}`
    }
    if (!file.endsWith('.test.ts') && inside(join(root, '__fixtures__'), target)) {
      return `Production import points to a test fixture: ${specifier}`
    }
    return
  }
  if (productionPackages.has(specifier)) return
  if (file.endsWith('.test.ts') && testPackages.has(specifier)) return
  // Sole exception for the test's syntax parser, an existing dev dependency, not shipped with the module.
  if (file === join(root, 'import-boundary.test.ts') && specifier === 'typescript') return
  return `External import not allowed: ${specifier}`
}

function imports(file: string, text: string): (string | undefined)[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const result: (string | undefined)[] = [...source.referencedFiles, ...source.typeReferenceDirectives].map(ref =>
    ref.fileName.startsWith('.') ? ref.fileName : source.referencedFiles.includes(ref) ? `./${ref.fileName}` : ref.fileName,
  )
  function add(node: ts.Node | undefined) {
    result.push(node && ts.isStringLiteralLike(node) ? node.text : undefined)
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier)
    } else if (ts.isExternalModuleReference(node)) {
      add(node.expression)
    } else if (ts.isImportTypeNode(node)) {
      add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined)
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return result
}

it('keeps production and test imports inside the shared logger config boundary', () => {
  const failures: string[] = []
  for (const file of files(root)) {
    if (!inside(root, realpathSync(file))) failures.push(`${relative(root, file)} escapes the shared folder`)
    else if (statSync(file).isDirectory()) failures.push(`${relative(root, file)} is a symlinked directory`)
    else if (sourceFile.test(file)) {
      for (const specifier of imports(file, readFileSync(file, 'utf8'))) {
        const error = violation(file, specifier)
        if (error) failures.push(`${relative(root, file)}: ${error}`)
      }
    }
  }
  expect(failures).toEqual([])
})

it('rejects dashboard and React imports, including lazy, type-only and re-exported imports', () => {
  const lines = [
    "import { test } from 'vitest'", "import { readFileSync } from 'node:fs'", "import type { T } from './schema'",
    "export * from '../decodeCanFrame'", "type T = import('react/jsx-runtime').JSX", "import 'react-dom'",
    "void import('@/state/ConfigContext')", 'void import(something)',
  ]
  const testPath = join(root, 'example.test.ts')
  const productionPath = join(root, 'example.ts')
  const specifiers = imports(testPath, lines.join('\n'))
  expect(specifiers.map(s => Boolean(violation(testPath, s)))).toEqual([false, false, false, true, true, true, true, true])
  expect(specifiers.map(s => Boolean(violation(productionPath, s)))).toEqual([true, true, false, true, true, true, true, true])
})
