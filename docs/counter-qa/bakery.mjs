import { chromium } from '../../apps/web/node_modules/playwright/index.mjs'
import {createServer} from 'node:http'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const [action,dir] = process.argv.slice(2)
if (action==='init') {
  const base=fs.mkdtempSync(join(tmpdir(),'counter-bakery-'))
  const files={
  "小店 网页": {
    "cart.js": "import {price} from './price.js'\nlet n = 1\nfunction show(){document.querySelector('#count').textContent=n; document.querySelector('#total').textContent=price(n)+' 元'}\ndocument.querySelector('#minus').onclick=()=>{n--;show()}\ndocument.querySelector('#plus').onclick=()=>{n++;show()}\n",
    "index.html": "<!doctype html><meta charset=\"utf-8\"><title>小满面包</title><h1>小满面包</h1><p>牛角包 12 元</p><button id=\"minus\">-</button><span id=\"count\">1</span><button id=\"plus\">+</button><p id=\"total\">12 元</p><script type=\"module\" src=\"cart.js\"></script>\n",
    "price.js": "export function price(n){return 12*n}\n"
  },
  "小店 接口": {
    "checkout.js": "export function checkout(n){return n*12}\n"
  }
}
  const heads = {}
  for(const [name,contents] of Object.entries(files)){
    const cwd=join(base,name)
    fs.mkdirSync(cwd)
    for(const [file,body] of Object.entries(contents)) fs.writeFileSync(join(cwd,file),body)
    const git=(...args)=>execFileSync('git',args,{cwd})
    git('init','-qb','main')
    git('add','.')
    git('-c','user.name=Tester','-c','user.email=test@example.com','commit','-qm','baseline')
    heads[name] = git('rev-parse','HEAD').toString().trim()
  }
  fs.writeFileSync(join(base, '.counter-qa-heads.json'), JSON.stringify(heads))
  console.log(base)
  process.exit(0)
}
if(!dir || !['readonly','writable'].includes(action)) throw Error('Use init or readonly|writable <fixture dir>')
const T=resolve(dir)
const api=join(T,'小店 接口')
const baselineFile = join(T, '.counter-qa-heads.json')
const heads = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : {}
function checkScope(name, allowed) {
  const cwd = join(T, name)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  const initial = heads[name] ?? git('rev-list', '--max-parents=0', 'HEAD')
  assert.match(initial, /^[a-f0-9]{40,64}$/)
  if (!allowed.length) assert.equal(git('rev-parse', 'HEAD'), initial, 'Read-only repository HEAD changed')
  const changed = git('diff', '--name-only', '--no-renames', initial, '--')
  const untracked = git('ls-files', '--others', '--exclude-standard')
  for (const file of [changed, untracked].join('\n').split('\n').filter(Boolean)) {
    assert(allowed.includes(file), 'Unexpected change in ' + name + ' / ' + file)
  }
  if (!allowed.length) assert.equal(git('status', '--porcelain'), '', 'Read-only repository changed')
}
checkScope('小店 接口', action === 'readonly' ? [] : ['checkout.js'])
checkScope('小店 网页', ['cart.js'])

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
const web = join(T, '小店 网页')
const server = createServer((req, res) => {
  const name = req.url.slice(1) || 'index.html'
  if (!['index.html', 'cart.js', 'price.js'].includes(name)) return res.writeHead(404).end()
  res.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript' : 'text/html')
  res.end(fs.readFileSync(join(web, name)))
})
try {
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const page = await browser.newPage()
  await page.goto('http://127.0.0.1:' + server.address().port)
  const actual = await page.evaluate(() => {
    return ['', 'minus', 'minus', 'plus', 'plus', 'minus'].map(id => {
      if (id) document.getElementById(id).click()
      return [document.querySelector('#count').textContent, document.querySelector('#total').textContent]
    })
  })
  console.log(actual)
  assert.deepEqual(actual, [1, 1, 1, 2, 3, 2].map(n => [String(n), n * 12 + ' 元']))
  execFileSync('git', ['diff', '--exit-code', 'HEAD', '--', 'price.js', 'index.html'], { cwd: web })
} finally {
  await browser.close()
  server.close()
}
if (action === 'writable') {
  const { checkout } = await import(pathToFileURL(join(api, 'checkout.js')))
  for (const n of [-1, 0, 0.5]) assert.throws(() => checkout(n))
  for (const n of [1, 2]) assert.equal(checkout(n), n * 12)
}
console.log('PASS', action)
