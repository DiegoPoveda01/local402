//! One random payment against a Soroswap-like pool, and the four invariants of `pay` it must keep.
//! Shared by the property tests (`props.rs`) and the fuzz target (`contracts/fuzz`).

extern crate std;

use super::{Error, FxPay, FxPayClient};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{
        Address as _, EnvTestConfig, Ledger as _, MockAuth, MockAuthInvoke,
    },
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{LedgerEntry, LedgerKey, ScAddress},
    Address, Env, IntoVal, Vec,
};

/// How the router behaves on the swap. Anything but `HONEST` tries to break an invariant.
pub const HONEST: u32 = 0;
/// Pulls everything FxPay holds instead of the quoted input.
pub const GREEDY: u32 = 1;
/// Delivers one unit less than asked.
pub const SHORT: u32 = 2;
/// Wants one unit more than it quoted.
pub const REQUOTE: u32 = 3;
/// Pulls one unit less than it quoted.
pub const UNDERPULL: u32 = 4;

const DEADLINE: u64 = 100;
const LIQUIDITY: i128 = 1 << 100;

/// Input and output reserves of a pool. An empty one does not exist.
#[contracttype]
#[derive(Clone, Copy, Debug)]
pub struct Pool {
    pub input: i128,
    pub output: i128,
}

impl Pool {
    /// Constant product with a 0.3% fee, rounded up: the input that buys `amount_out`.
    fn amount_in(&self, amount_out: i128) -> Option<i128> {
        if self.input <= 0 || amount_out <= 0 || amount_out >= self.output {
            return None;
        }
        Some(self.input * amount_out * 1000 / ((self.output - amount_out) * 997) + 1)
    }
}

#[contracttype]
enum Key {
    Direct,
    Hub,
    Mode,
}

#[contract]
struct PoolRouter;

#[contractimpl]
impl PoolRouter {
    pub fn __constructor(env: Env, direct: Pool, hub: Pool, mode: u32) {
        env.storage().instance().set(&Key::Direct, &direct);
        env.storage().instance().set(&Key::Hub, &hub);
        env.storage().instance().set(&Key::Mode, &mode);
    }

    pub fn router_get_amounts_in(env: Env, amount_out: i128, path: Vec<Address>) -> Vec<i128> {
        let key = if path.len() == 2 { Key::Direct } else { Key::Hub };
        let pool: Pool = env.storage().instance().get(&key).unwrap();
        let mut amounts = vec![&env, pool.amount_in(amount_out).expect("no pool")];
        for _ in 1..path.len() {
            amounts.push_back(amount_out);
        }
        amounts
    }

    pub fn router_pair_for(env: Env, _token_a: Address, _token_b: Address) -> Address {
        env.current_contract_address()
    }

    pub fn swap_tokens_for_exact_tokens(
        env: Env,
        amount_out: i128,
        amount_in_max: i128,
        path: Vec<Address>,
        to: Address,
        deadline: u64,
    ) -> Vec<i128> {
        to.require_auth();
        assert!(env.ledger().timestamp() <= deadline, "expired");
        let amounts = Self::router_get_amounts_in(env.clone(), amount_out, path.clone());
        let mode: u32 = env.storage().instance().get(&Key::Mode).unwrap();
        let input = TokenClient::new(&env, &path.get(0).unwrap());
        let quoted = amounts.get(0).unwrap();
        let amount_in = match mode {
            GREEDY => input.balance(&to),
            REQUOTE => quoted + 1,
            UNDERPULL => quoted - 1,
            _ => quoted,
        };
        assert!(mode == GREEDY || amount_in <= amount_in_max, "excessive input");
        let pair = env.current_contract_address();
        input.transfer(&to, &pair, &amount_in);
        let delivered = if mode == SHORT { amount_out - 1 } else { amount_out };
        TokenClient::new(&env, &path.last().unwrap()).transfer(&pair, &to, &delivered);
        amounts
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Case {
    pub direct: Pool,
    pub hub: Pool,
    pub mode: u32,
    pub dest_amount: i128,
    pub max_send: i128,
    /// What the payer holds before paying.
    pub funds: i128,
    pub now: u64,
}

/// (direct reserves, hub reserves, mode, dest_amount, max_send, flags)
pub type Raw = ([u64; 2], [u64; 2], u8, i64, i64, u8);

impl Case {
    /// Shapes raw numbers so that most cases reach the swap, without ruling any value out.
    pub fn from_raw((direct, hub, mode, dest_amount, max_send, flags): Raw) -> Case {
        // Reserves stay under 2^56 so the pool's own arithmetic fits an i128.
        let pool = |r: [u64; 2]| Pool { input: (r[0] >> 8) as i128, output: (r[1] >> 8) as i128 };
        let (direct, hub) = (pool(direct), pool(hub));
        let mut case = Case { direct, hub, mode: (mode as u32 % 8).saturating_sub(3), dest_amount: dest_amount as i128, max_send: 0, funds: 0, now: 0 };
        if flags & 0b11 != 0b11 {
            case.dest_amount = (dest_amount as i128).abs() % direct.output.max(hub.output).max(1) + 1;
        }
        // Next to the exact cost, where an off-by-one would show, or anywhere at all.
        case.max_send = match case.cost() {
            Some(cost) if flags & 0b1100 != 0b1100 => cost + (max_send.rem_euclid(1000) - 100) as i128,
            _ => max_send as i128,
        };
        case.funds = if flags & 0b11_0000 == 0b11_0000 { case.max_send.max(1) - 1 } else { LIQUIDITY };
        case.now = if flags & 0b1100_0000 == 0b1100_0000 { DEADLINE + 1 } else { 0 };
        case
    }

    /// The cheaper of the two routes, computed here rather than by the contract.
    fn cost(&self) -> Option<i128> {
        [self.direct, self.hub].iter().filter_map(|pool| pool.amount_in(self.dest_amount)).min()
    }

    /// What `pay` must answer when the router is honest. `Err(None)`: it fails outside FxPay.
    fn expected(&self) -> Result<i128, Option<Error>> {
        if self.max_send <= 0 || self.dest_amount <= 0 {
            return Err(Some(Error::InvalidAmount));
        }
        let cost = self.cost().ok_or(Some(Error::NoRoute))?;
        if cost > self.max_send {
            return Err(Some(Error::ExcessiveInput));
        }
        if self.funds < self.max_send || self.now > DEADLINE {
            return Err(None);
        }
        Ok(cost)
    }
}

/// Balances after the payment, as changes, and what `pay` answered.
#[derive(Debug)]
pub struct Outcome {
    case: Case,
    result: Result<i128, Option<Error>>,
    payer_spent: i128,
    seller_received: i128,
    router_received: i128,
    kept_by_fxpay: (i128, i128),
    storage_intact: bool,
}

/// Every ledger entry `contract` owns: its instance, which holds the router and the hub, and any data.
fn storage_of(env: &Env, contract: &Address) -> std::vec::Vec<LedgerEntry> {
    let contract = ScAddress::from(contract);
    let entries = env.host().get_stored_entries().unwrap().into_iter();
    entries
        .filter(|(key, _)| matches!(&**key, LedgerKey::ContractData(data) if data.contract == contract))
        .filter_map(|(_, value)| value.map(|(entry, _)| (*entry).clone()))
        .collect()
}

pub fn run(case: Case) -> Outcome {
    let env = Env::new_with_config(EnvTestConfig { capture_snapshot_at_drop: false });
    env.ledger().set_timestamp(case.now);
    env.mock_all_auths();

    let issuer = Address::generate(&env);
    let token = || env.register_stellar_asset_contract_v2(issuer.clone()).address();
    let (send, dest, hub) = (token(), token(), token());
    let router = env.register(PoolRouter, (case.direct, case.hub, case.mode));
    let fx = env.register(FxPay, (router.clone(), hub.clone()));
    let (payer, seller) = (Address::generate(&env), Address::generate(&env));
    StellarAssetClient::new(&env, &send).mint(&payer, &case.funds);
    StellarAssetClient::new(&env, &dest).mint(&router, &LIQUIDITY);

    // Exactly what an x402 client signs, so a call that needs any other authorization fails.
    env.mock_auths(&[MockAuth {
        address: &payer,
        invoke: &MockAuthInvoke {
            contract: &fx,
            fn_name: "pay",
            args: (payer.clone(), send.clone(), case.max_send, dest.clone(), case.dest_amount, seller.clone(), DEADLINE)
                .into_val(&env),
            sub_invokes: &[MockAuthInvoke {
                contract: &send,
                fn_name: "transfer",
                args: (payer.clone(), fx.clone(), case.max_send).into_val(&env),
                sub_invokes: &[],
            }],
        },
    }]);
    let storage = storage_of(&env, &fx);
    assert_eq!(storage.len(), 1, "FxPay has its instance entry and nothing else");
    let client = FxPayClient::new(&env, &fx);
    let result = match client.try_pay(&payer, &send, &case.max_send, &dest, &case.dest_amount, &seller, &DEADLINE) {
        Ok(spent) => Ok(spent.unwrap()),
        Err(Ok(error)) => Err([Error::InvalidAmount, Error::SameAsset, Error::ExcessiveInput, Error::NoRoute]
            .into_iter()
            .find(|e| error == soroban_sdk::Error::from_contract_error(*e as u32))),
        Err(Err(_)) => Err(None),
    };

    let (sent, delivered) = (TokenClient::new(&env, &send), TokenClient::new(&env, &dest));
    Outcome {
        case,
        result,
        payer_spent: case.funds - sent.balance(&payer),
        seller_received: delivered.balance(&seller),
        router_received: sent.balance(&router),
        kept_by_fxpay: (sent.balance(&fx), delivered.balance(&fx)),
        storage_intact: storage_of(&env, &fx) == storage,
    }
}

impl Outcome {
    pub fn paid(&self) -> bool {
        self.result.is_ok()
    }

    pub fn seller_receives_exactly_dest_amount(&self) {
        let due = if self.paid() { self.case.dest_amount } else { 0 };
        assert_eq!(self.seller_received, due, "{self:?}");
    }

    pub fn payer_never_spends_more_than_max_send(&self) {
        match self.result {
            Ok(spent) => assert!(self.payer_spent == spent && spent > 0 && spent <= self.case.max_send, "{self:?}"),
            Err(_) => assert_eq!(self.payer_spent, 0, "{self:?}"),
        }
    }

    /// All that left the payer reached the pool, so the rest of `max_send` is back with the payer.
    pub fn unused_input_goes_back(&self) {
        assert_eq!(self.kept_by_fxpay, (0, 0), "{self:?}");
        assert_eq!(self.router_received, self.payer_spent, "{self:?}");
    }

    pub fn storage_does_not_change(&self) {
        assert!(self.storage_intact, "{self:?}");
    }

    /// With an honest router the answer is known beforehand, so a payment that wrongly fails shows up too.
    pub fn answers_as_expected(&self) {
        if self.case.mode == HONEST {
            assert_eq!(self.result, self.case.expected(), "{self:?}");
        }
    }
}
