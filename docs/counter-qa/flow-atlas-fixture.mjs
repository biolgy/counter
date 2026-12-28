// node docs/counter-qa/flow-atlas-fixture.mjs
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(mkdtempSync(join(tmpdir(), 'counter-scout-')), '小店 网页')
for (const layer of ['web', 'gateway', 'services', 'policies', 'tests']) {
  mkdirSync(join(root, layer), { recursive: true })
  for (const domain of ['checkout', 'rewards', 'profile', 'shipping', 'orders', 'catalog',
    'invoices', 'cart', 'stock', 'returns', 'support', 'pricing']) {
    writeFileSync(join(root, layer, domain + '.js'), 'export const area = "' + domain + '"\n')
  }
}
const sources = {
  'web/cart.js': "import {submit} from '../gateway/orders.js'\nexport function buy(cart){return submit({items:cart})}",
  'gateway/orders.js': "import {quote} from '../services/checkout.js'\nexport const submit = order => quote(order.items)",
  'services/checkout.js': "import {charge} from '../policies/shipping.js'\nimport {subtotal} from './pricing.js'\n"
    + "export function quote(items){ const n=subtotal(items);return n+charge(n) }",
  'services/pricing.js': 'export const subtotal = items => items.reduce((sum,item)=>sum+item.price*item.qty,0)',
  'policies/shipping.js': 'export function charge(n){ return n>99 ? 0 : 8 }',
  'tests/checkout.js': "import {buy} from '../web/cart.js'\nimport assert from 'node:assert/strict'\nassert.equal(buy([{price:100,qty:1}]),100)",
  'package.json': '{"type":"module"}',
}
for (const [path, content] of Object.entries(sources)) writeFileSync(join(root, path), content + '\n')
for (const args of [['init', '-q', '-b', 'main'], ['add', '.'],
  ['-c', 'user.name=QA', '-c', 'user.email=qa@example.test', 'commit', '-qm', 'init']]) {
  execFileSync('git', args, { cwd: root })
}
console.log(root)
