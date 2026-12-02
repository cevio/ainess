import dns from 'node:dns'

const lookup = dns.lookup
dns.lookup = /** @type {typeof dns.lookup} */ ((host, options, callback) => {
  if (host !== 'registry-pending.test') return Reflect.apply(lookup, dns, [host, options, callback])
  // Keep the event loop alive while simulating a DNS request that has not completed.
  setInterval(() => {}, 2_147_483_647)
  process.stdout.write('resolving Registry host\n')
})
