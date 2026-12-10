use arch_program::program_error::ProgramError;

macro_rules! perps_errors {
    ($(($variant:ident, $code:expr, $label:literal)),+ $(,)?) => {
        #[repr(u32)]
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        pub enum PerpsError {
            $($variant = $code,)+
        }

        impl PerpsError {
            pub const ALL: &'static [Self] = &[$(Self::$variant,)+];

            pub const fn code(self) -> u32 {
                self as u32
            }

            pub const fn label(self) -> &'static str {
                match self {
                    $(Self::$variant => $label,)+
                }
            }

            pub const fn from_code(code: u32) -> Option<Self> {
                match code {
                    $($code => Some(Self::$variant),)+
                    _ => None,
                }
            }
        }
    };
}

perps_errors! {
    (InstructionDecodeFailed, 0, "instruction_decode_failed"),
    (AccountMissing, 1, "account_missing"),
    (SignerMissing, 2, "signer_missing"),
    (AccountNotWritable, 3, "account_not_writable"),
    (AccountOwnerMismatch, 4, "account_owner_mismatch"),
    (AccountDataInvalid, 5, "account_data_invalid"),
    (DiscriminatorMismatch, 6, "discriminator_mismatch"),
    (AlreadyInitialized, 7, "already_initialized"),
    (PdaMismatch, 8, "pda_mismatch"),
    (SystemProgramMismatch, 9, "system_program_mismatch"),
    (TokenProgramMismatch, 10, "token_program_mismatch"),
    (CpiFailed, 11, "cpi_failed"),
    (ClockInvalid, 12, "clock_invalid"),
    (MathOverflow, 13, "math_overflow"),
    (SameAccount, 14, "same_account"),

    (AdminMismatch, 20, "admin_mismatch"),
    (OperatorMismatch, 21, "operator_mismatch"),
    (OwnerMismatch, 22, "owner_mismatch"),
    (ExchangeMismatch, 23, "exchange_mismatch"),
    (MintInvalid, 24, "mint_invalid"),
    (VaultInvalid, 25, "vault_invalid"),
    (ConfigInvalid, 26, "config_invalid"),
    (Paused, 27, "paused"),

    (ZeroAmount, 40, "zero_amount"),
    (InsufficientBalance, 41, "insufficient_balance"),
    (WithdrawSeqMismatch, 42, "withdraw_seq_mismatch"),
    (NoWithdrawRequest, 43, "no_withdraw_request"),
    (WithdrawNotReady, 44, "withdraw_not_ready"),

    (SettleSeqMismatch, 60, "settle_seq_mismatch"),
    (SettleNotZeroSum, 61, "settle_not_zero_sum"),
    (SettleAccountCount, 62, "settle_account_count"),
    (SettleEmpty, 63, "settle_empty"),
    (SettleAccountOrder, 64, "settle_account_order"),

    (AgentInvalid, 70, "agent_invalid"),
    (AgentExpiryInvalid, 71, "agent_expiry_invalid"),
    (AgentRegistryFull, 72, "agent_registry_full"),
}

impl From<PerpsError> for ProgramError {
    fn from(error: PerpsError) -> Self {
        Self::Custom(error.code())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn codes_and_labels_are_unique() {
        let mut codes = HashSet::new();
        let mut labels = HashSet::new();
        for error in PerpsError::ALL {
            assert!(
                codes.insert(error.code()),
                "duplicate code {}",
                error.code()
            );
            assert!(
                labels.insert(error.label()),
                "duplicate label {}",
                error.label()
            );
            assert_eq!(PerpsError::from_code(error.code()), Some(*error));
        }
    }
}
