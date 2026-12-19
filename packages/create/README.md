# create-local402

A first paid [x402](https://x402.org) route on Stellar testnet, priced in your currency, in one command.

```bash
npm create local402@latest
```

It asks for a price ("50 CLP", "1.20 EUR", "0.01 UF"…), then:

1. creates three testnet accounts with Friendbot: the seller, a facilitator that pays the network fees, and a buyer;
2. adds the USDC trustline to the seller;
3. writes `local402-app/`, an Express app that sells `GET /hello` at that price, with its own facilitator in the
   same process, and installs it;
4. starts it and pays it twice as the buyer, with USDC (`exact`) and with XLM (`exact-fx`, the seller still
   receives exact USDC), and prints both transaction links.

```text
ok    Friendbot created the seller, facilitator and buyer accounts
ok    seller USDC trustline
ok    npm install
ok    the app answers 402 at http://localhost:4021/hello
ok    quote: 50 CLP in USDC
ok    paid 50 CLP with USDC (exact)
      https://stellar.expert/explorer/testnet/tx/…
ok    paid 50 CLP with XLM (exact-fx)
      https://stellar.expert/explorer/testnet/tx/…
```

Then `cd local402-app && npm start` runs it again. The secrets are testnet keys in `.env`, which is gitignored.

Options: `npm create local402@latest my-shop -- --price "1.20 EUR"`, and `--no-install` to write the files
only. A failure names the step that failed, so you know if it was Friendbot, Horizon or the app.

Node 20.12 or later.

## Mainnet

`--mainnet`, spelled exactly, is the only way off testnet. It creates no accounts and calls no Friendbot: it
reads yours from the environment and checks them on the ledger before writing anything.

```bash
PAY_TO=G... FACILITATOR_PRIVATE_KEYS=S... BUYER_SECRET=S... npm create local402@latest my-shop -- --mainnet
```

- `PAY_TO`: the seller, which must already have a USDC trustline. Its secret is never asked for.
- `FACILITATOR_PRIVATE_KEYS`: pays the network fees, so it needs at least 3 XLM. It only settles for `PAY_TO`.
- `BUYER_SECRET` (optional): holds USDC and pays the route once, so you see a real payment. Leave it out to pay
  nothing.

If something is missing it says all of it at once and writes nothing:

```text
FAIL  mainnet accounts: seller USDC trustline, facilitator XLM
  - facilitator GAQK… does not exist on mainnet: send it at least 3 XLM
```

The buyer's USDC is checked against the quote before it signs. More on running a facilitator on mainnet:
[docs/facilitator.md](https://github.com/DiegoPoveda01/local402/blob/main/docs/facilitator.md).

MIT
