-- Legacy data that never moved out of _default._default (Lab 1 / Lab 3 collection-splitting exercise).
CREATE PRIMARY INDEX IF NOT EXISTS `#primary` ON `premiumpay`.`_default`.`_default`;
CREATE INDEX IF NOT EXISTS ix_default_type ON `premiumpay`.`_default`.`_default`(type, market);
