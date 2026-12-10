//! Instruction data: a Borsh-encoded [`PerpsInstruction`], whose first byte
//! is the variant tag. The accounts each one takes are listed on its handler
//! in `processor.rs` and built in `builders.rs`.

use arch_program::pubkey::Pubkey;
use borsh::{BorshDeserialize, BorshSerialize};

#[derive(Clone, Debug, PartialEq, Eq, BorshSerialize, BorshDeserialize)]
pub enum PerpsInstruction {
    /// Creates the exchange and its vault. The signer becomes the admin.
    Init {
        operator: Pubkey,
        withdraw_delay_s: i64,
    },
    /// Admin: changes any of the settings. `None` leaves a field as it is.
    SetConfig {
        admin: Option<Pubkey>,
        operator: Option<Pubkey>,
        withdraw_delay_s: Option<i64>,
        paused: Option<bool>,
    },
    /// Creates the collateral account of `owner`. Anyone may pay for it.
    CreateAccount { owner: Pubkey },
    /// Owner: names the key that signs orders for this account offchain.
    SetAgent { agent: Pubkey, expires_at: i64 },
    /// Moves tokens into the vault and credits an account. Anyone may fund
    /// any account.
    Deposit { amount: u64 },
    /// Owner and operator together: pays out at once. `withdraw_seq` must be
    /// the account's current value.
    Withdraw { amount: u64, withdraw_seq: u64 },
    /// Owner alone: asks to leave. Replaces any earlier request and restarts
    /// its delay.
    RequestWithdraw { amount: u64 },
    /// Owner alone: drops the pending request.
    CancelWithdraw,
    /// Owner alone, once the delay has passed: pays out the requested amount,
    /// or the whole balance if that is smaller.
    ExecuteWithdraw,
    /// Operator: applies batch `seq`. `deltas[i]` is added to the balance of
    /// the i-th account after the fixed ones. The deltas must sum to zero.
    Settle { seq: u64, deltas: Vec<i64> },
}
