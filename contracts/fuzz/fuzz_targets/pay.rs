#![no_main]
//! Random payments against honest and dishonest routers: every one must keep the four invariants of `pay`.
//! Run with `cargo +nightly fuzz run pay` from `contracts/fuzz`.

use fx_pay::{Error, FxPay, FxPayClient};
use libfuzzer_sys::fuzz_target;

#[path = "../../fx-pay/src/test/invariants.rs"]
mod invariants;

fuzz_target!(|raw: invariants::Raw| {
    let outcome = invariants::run(invariants::Case::from_raw(raw));
    outcome.seller_receives_exactly_dest_amount();
    outcome.payer_never_spends_more_than_max_send();
    outcome.unused_input_goes_back();
    outcome.storage_does_not_change();
    outcome.answers_as_expected();
});
