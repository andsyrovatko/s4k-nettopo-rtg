-- Clear legacy manual custom_alias overrides so live SNMP if_alias is always displayed
UPDATE interfaces SET custom_alias = NULL WHERE custom_alias IS NOT NULL;
