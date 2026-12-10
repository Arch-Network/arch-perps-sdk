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
    /// Owner: adds or renews an additional trading grant, for up to 30 days.
    RegisterAgent { agent: Pubkey, expires_at: i64 },
    /// Owner: removes this key from the registry and any matching legacy slot.
    RevokeAgent { agent: Pubkey },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn existing_instruction_tags_are_frozen() {
        let key = Pubkey::new_from_array([0x11; 32]);
        let instructions = [
            PerpsInstruction::Init {
                operator: key,
                withdraw_delay_s: 3_600,
            },
            PerpsInstruction::SetConfig {
                admin: None,
                operator: None,
                withdraw_delay_s: None,
                paused: None,
            },
            PerpsInstruction::CreateAccount { owner: key },
            PerpsInstruction::SetAgent {
                agent: key,
                expires_at: 1_800_000_000,
            },
            PerpsInstruction::Deposit { amount: 1 },
            PerpsInstruction::Withdraw {
                amount: 1,
                withdraw_seq: 2,
            },
            PerpsInstruction::RequestWithdraw { amount: 1 },
            PerpsInstruction::CancelWithdraw,
            PerpsInstruction::ExecuteWithdraw,
            PerpsInstruction::Settle {
                seq: 1,
                deltas: vec![-1, 1],
            },
        ];
        for (tag, instruction) in instructions.iter().enumerate() {
            assert_eq!(borsh::to_vec(instruction).unwrap()[0], tag as u8);
        }
    }

    #[test]
    fn set_agent_keeps_its_existing_bytes() {
        let instruction = PerpsInstruction::SetAgent {
            agent: Pubkey::new_from_array([0x11; 32]),
            expires_at: 0x0102_0304_0506_0708,
        };
        let bytes = [&[3][..], &[0x11; 32], &[8, 7, 6, 5, 4, 3, 2, 1]].concat();
        assert_eq!(borsh::to_vec(&instruction).unwrap(), bytes);
        assert_eq!(
            borsh::from_slice::<PerpsInstruction>(&bytes).unwrap(),
            instruction
        );
    }
}
