import { execFileSync } from 'node:child_process'
import { valid } from 'semver'

const version = process.argv[2]
if (!version || valid(version) !== version || !/^\d+\.\d+\.\d+(-beta\.[1-9]\d*)?$/u.test(version)) {
  throw new Error('Use pnpm release 0.3.1-beta.1 or pnpm release 0.3.1')
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
if (git('status', '--porcelain') || git('branch', '--show-current') !== 'main') throw new Error('Release from a clean main branch')
const remote = git('remote').split('\n').find(name => /github\.com[:/]biolgy\/counter(?:\.git)?$/iu.test(git('remote', 'get-url', '--push', name)))
if (!remote) throw new Error('No biolgy/counter push remote')
const tag = 'v' + version
if (git('tag', '--list', tag)) {
  if (git('rev-parse', tag + '^{commit}') !== git('rev-parse', 'HEAD')) throw new Error('Tag already exists at another commit')
} else git('tag', '-a', tag, '-m', 'Counter ' + version)
execFileSync('git', ['push', '--atomic', remote, 'HEAD:refs/heads/main', 'refs/tags/' + tag], { stdio: 'inherit' })
