-- Merge the accidentally duplicated Kiriiti/Kiriti tenant records.
-- Canonical tenant ID is the currently provisioned tenant:
--   c4b4c163-2ebc-4b3b-bcb1-7eb972682a12
-- This preserves the tenant ID already stored by the Android installation.
-- The original 422 contacts are moved; no contacts are deleted or re-imported.
--
-- Run once against the production database after taking a verified backup.
-- The procedure aborts and rolls back if either tenant/group is missing or if
-- the combined contact data contains duplicate phone numbers.

DELIMITER //

DROP PROCEDURE IF EXISTS merge_duplicate_kiriiti_tenant//
CREATE PROCEDURE merge_duplicate_kiriiti_tenant()
BEGIN
  DECLARE v_count INT DEFAULT 0;
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    ROLLBACK;
    DROP TEMPORARY TABLE IF EXISTS tmp_kiriiti_memberships;
    RESIGNAL;
  END;

  START TRANSACTION;

  SELECT COUNT(*) INTO v_count
  FROM tenants
  WHERE tenant_id IN (
    '00000000-0000-4000-8000-000000000001',
    'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
  );
  IF v_count <> 2 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Expected both Kiriiti tenant records. No changes made.';
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM contact_groups
  WHERE (tenant_id='00000000-0000-4000-8000-000000000001'
         AND remoteId='d9ce5efb-c1da-4f54-b67d-428dd11c123f')
     OR (tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
         AND remoteId='c4c1d829-aa04-40a7-a436-7e5f22da95aa');
  IF v_count <> 2 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Expected both known Kiriiti group records. No changes made.';
  END IF;

  -- The destination has a tenant-scoped unique phone index. Check the
  -- combined data set, including duplicates already inside either tenant,
  -- before changing any tenant IDs.
  SELECT COUNT(*) INTO v_count
  FROM (
    SELECT phoneNumber
    FROM contacts
    WHERE tenant_id IN (
      '00000000-0000-4000-8000-000000000001',
      'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
    )
      AND phoneNumber IS NOT NULL AND phoneNumber<>''
    GROUP BY phoneNumber
    HAVING COUNT(*) > 1
  ) AS duplicate_phones;
  IF v_count <> 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'Duplicate phone numbers exist in the combined tenant data. Reconcile them before merging.';
  END IF;

  -- tenant_device_bindings has a globally unique device_id. Abort with a
  -- clear diagnostic if both tenant records currently contain the same device.
  SELECT COUNT(*) INTO v_count
  FROM tenant_device_bindings AS old_binding
  JOIN tenant_device_bindings AS canonical_binding
    ON canonical_binding.device_id=old_binding.device_id
  WHERE old_binding.tenant_id='00000000-0000-4000-8000-000000000001'
    AND canonical_binding.tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12';
  IF v_count <> 0 THEN
    SIGNAL SQLSTATE '45000'
      SET MESSAGE_TEXT = 'A device is bound to both tenant records. Reconcile duplicate device bindings before merging.';
  END IF;

  -- Save memberships before changing parent tenant IDs. The original group ID
  -- is mapped to the group ID already known by the Android installation.
  DROP TEMPORARY TABLE IF EXISTS tmp_kiriiti_memberships;
  CREATE TEMPORARY TABLE tmp_kiriiti_memberships AS
    SELECT
      contactRemoteId,
      CASE
        WHEN groupRemoteId='d9ce5efb-c1da-4f54-b67d-428dd11c123f'
          THEN 'c4c1d829-aa04-40a7-a436-7e5f22da95aa'
        ELSE groupRemoteId
      END AS groupRemoteId,
      createdAt
    FROM contact_group_members
    WHERE tenant_id IN (
      '00000000-0000-4000-8000-000000000001',
      'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
    );

  -- Remove child rows temporarily because the membership table has composite
  -- tenant-aware foreign keys to contacts and contact_groups.
  DELETE FROM contact_group_members
  WHERE tenant_id IN (
    '00000000-0000-4000-8000-000000000001',
    'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
  );

  -- Move all original tenant data into the tenant ID already held by Android.
  UPDATE contacts
  SET tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
  WHERE tenant_id='00000000-0000-4000-8000-000000000001';

  UPDATE contact_groups
  SET tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
  WHERE tenant_id='00000000-0000-4000-8000-000000000001';

  -- Point legacy single-group fields at the group ID already known by Android.
  UPDATE contacts
  SET groupRemoteId='c4c1d829-aa04-40a7-a436-7e5f22da95aa'
  WHERE tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
    AND groupRemoteId='d9ce5efb-c1da-4f54-b67d-428dd11c123f';

  -- Keep the Android-known group ID, but retain the original group's
  -- display name, description, timestamp and archive state.
  UPDATE contact_groups AS target
  JOIN contact_groups AS source
    ON source.tenant_id=target.tenant_id
   AND source.remoteId='d9ce5efb-c1da-4f54-b67d-428dd11c123f'
  SET target.name=source.name,
      target.description=source.description,
      target.updatedAt=GREATEST(COALESCE(target.updatedAt,0),COALESCE(source.updatedAt,0)),
      target.archived=source.archived
  WHERE target.tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
    AND target.remoteId='c4c1d829-aa04-40a7-a436-7e5f22da95aa';

  -- Retain the second group ID already known by Android. The original group
  -- is removed only after its memberships and legacy references are remapped.
  DELETE FROM contact_groups
  WHERE tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
    AND remoteId='d9ce5efb-c1da-4f54-b67d-428dd11c123f';

  UPDATE tenant_device_bindings
  SET tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
  WHERE tenant_id='00000000-0000-4000-8000-000000000001';

  UPDATE tenant_registration_codes
  SET tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
  WHERE tenant_id='00000000-0000-4000-8000-000000000001';

  INSERT IGNORE INTO contact_group_members
    (tenant_id,contactRemoteId,groupRemoteId,createdAt)
  SELECT
    'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12',
    contactRemoteId,groupRemoteId,createdAt
  FROM tmp_kiriiti_memberships;

  -- Remove the now-empty legacy tenant and standardise the surviving identity.
  DELETE FROM tenants
  WHERE tenant_id='00000000-0000-4000-8000-000000000001';

  UPDATE tenants
  SET name='Kiriiti', slug='kiriiti', updated_at=UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000
  WHERE tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12';

  DROP TEMPORARY TABLE IF EXISTS tmp_kiriiti_memberships;
  COMMIT;
END//

CALL merge_duplicate_kiriiti_tenant()//
DROP PROCEDURE IF EXISTS merge_duplicate_kiriiti_tenant//

DELIMITER ;

-- Verify after execution:
-- SELECT tenant_id,name,slug,status FROM tenants;
-- SELECT tenant_id,COUNT(*) AS contacts FROM contacts GROUP BY tenant_id;
-- SELECT tenant_id,COUNT(*) AS groups FROM contact_groups GROUP BY tenant_id;
-- SELECT tenant_id,COUNT(*) AS memberships FROM contact_group_members GROUP BY tenant_id;
-- SELECT tenant_id,device_id,status FROM tenant_device_bindings;
