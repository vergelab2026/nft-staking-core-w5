use anchor_lang::prelude::*;
use mpl_core::{
    accounts::BaseCollectionV1,
    fetch_plugin,
    instructions::{AddCollectionPluginV1CpiBuilder, UpdateCollectionPluginV1CpiBuilder},
    types::{Attribute, Attributes, Plugin, PluginAuthority, PluginType},
};
use crate::errors::StakingError;

// Increase or decrease the "total_staked" attribute on the Collection account
pub fn update_total_staked<'info>(
    mpl_core_program: &AccountInfo<'info>,
    collection: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    update_authority: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    signer_seeds: &[&[u8]],
    increase: bool,
) -> Result<()> {
    match fetch_plugin::<BaseCollectionV1, Attributes>(collection, PluginType::Attributes) {
        Err(_) => {
            // First stake in this collection: add the Attributes plugin with total_staked = 1
            require!(increase, StakingError::Underflow);
            AddCollectionPluginV1CpiBuilder::new(mpl_core_program)
                .collection(collection)
                .payer(payer)
                .authority(Some(update_authority))
                .system_program(system_program)
                .plugin(Plugin::Attributes(Attributes {
                    attribute_list: vec![Attribute {
                        key: "total_staked".to_string(),
                        value: "1".to_string(),
                    }],
                }))
                .init_authority(PluginAuthority::UpdateAuthority)
                .invoke_signed(&[signer_seeds])?;
        }
        Ok((_, fetched_attribute_list, _)) => {
            let mut attribute_list: Vec<Attribute> = Vec::new();
            let mut found = false;
            for attribute in fetched_attribute_list.attribute_list {
                if attribute.key == "total_staked" {
                    let current = attribute
                        .value
                        .parse::<u64>()
                        .map_err(|_| StakingError::InvalidAttribute)?;
                    let new_value = if increase {
                        current.checked_add(1).ok_or(StakingError::Overflow)?
                    } else {
                        current.checked_sub(1).ok_or(StakingError::Underflow)?
                    };
                    attribute_list.push(Attribute {
                        key: "total_staked".to_string(),
                        value: new_value.to_string(),
                    });
                    found = true;
                } else {
                    attribute_list.push(attribute);
                }
            }
            if !found {
                require!(increase, StakingError::Underflow);
                attribute_list.push(Attribute {
                    key: "total_staked".to_string(),
                    value: "1".to_string(),
                });
            }
            UpdateCollectionPluginV1CpiBuilder::new(mpl_core_program)
                .collection(collection)
                .payer(payer)
                .authority(Some(update_authority))
                .system_program(system_program)
                .plugin(Plugin::Attributes(Attributes { attribute_list }))
                .invoke_signed(&[signer_seeds])?;
        }
    }
    Ok(())
}
