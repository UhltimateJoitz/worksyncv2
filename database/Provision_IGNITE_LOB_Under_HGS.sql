-- WorkSync: add IGNITE as a distinct LOB under the existing HGS account.
-- SAFE PRE-FLIGHT: this script intentionally aborts if the canonical HGS account
-- is absent or ambiguous. It does not create a second account and does not guess
-- user/profile UUIDs or assign people to IGNITE.
-- Run in the intended environment only after reviewing the preflight result.

BEGIN;

DO $ignite_lob_preflight$
DECLARE
  v_account_count integer;
  v_account_id uuid;
BEGIN
  SELECT COUNT(*), MIN(id)
    INTO v_account_count, v_account_id
  FROM public.accounts
  WHERE account_key = 'hgs'
    AND status = 'active';

  IF v_account_count <> 1 THEN
    RAISE EXCEPTION
      'IGNITE LOB provisioning stopped: expected exactly one active account_key=hgs; found %. Inspect accounts before proceeding.',
      v_account_count;
  END IF;

  INSERT INTO public.account_lobs (account_id, lob_key, lob_name, status)
  VALUES (v_account_id, 'IGNITE', 'IGNITE', 'active')
  ON CONFLICT (account_id, lob_key) DO UPDATE
    SET lob_name = EXCLUDED.lob_name,
        status = 'active',
        updated_at = now();
END
$ignite_lob_preflight$;

COMMIT;

-- Read-only verification
SELECT a.account_key, a.account_name, l.lob_key, l.lob_name, l.status
FROM public.accounts a
JOIN public.account_lobs l ON l.account_id = a.id
WHERE a.account_key = 'hgs'
ORDER BY l.lob_key;
