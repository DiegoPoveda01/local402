//! The four invariants of `pay`, one property test each, over random pools, amounts, limits and
//! routers, dishonest ones included. A failing case is shrunk and printed.

use super::invariants::{run, Case, Outcome, Raw, HONEST};
use proptest::{prelude::*, strategy::ValueTree, test_runner::TestRunner};

fn outcome() -> impl Strategy<Value = Outcome> {
    any::<Raw>().prop_map(|raw| run(Case::from_raw(raw)))
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn the_seller_receives_exactly_dest_amount(o in outcome()) {
        o.seller_receives_exactly_dest_amount();
    }

    #[test]
    fn the_payer_never_spends_more_than_max_send(o in outcome()) {
        o.payer_never_spends_more_than_max_send();
    }

    #[test]
    fn unused_input_always_goes_back(o in outcome()) {
        o.unused_input_goes_back();
    }

    #[test]
    fn storage_does_not_change_during_pay(o in outcome()) {
        o.storage_does_not_change();
    }

    #[test]
    fn an_honest_router_gets_the_expected_answer(raw in any::<Raw>()) {
        run(Case { mode: HONEST, ..Case::from_raw(raw) }).answers_as_expected();
    }
}

/// The properties above say little if every case fails before the swap: a good share must pay.
#[test]
fn the_cases_are_not_vacuous() {
    let mut runner = TestRunner::deterministic();
    let paid = (0..200).filter(|_| outcome().new_tree(&mut runner).unwrap().current().paid()).count();
    assert!(paid >= 20, "only {paid} of 200 cases paid");
}
