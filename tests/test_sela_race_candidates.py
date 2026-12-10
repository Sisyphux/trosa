"""A database-guard refusal must name the other owners' accounts, never the caller's own."""
import unittest

from tests.test_sela_company_ownership_snapshot import app


def _snapshot(*accounts):
    return {'matches': [{
        'company_id': 'co-1', 'canonical_name': 'Example Ltd', 'matched_by': ['domain'],
        'accounts': [dict(account_id=f'acc-{owner}', owner_username=owner,
                          owner_display_name=owner.title(), account_status='未建联')
                     for owner in accounts],
    }]}


class RaceConflictCandidatesTests(unittest.TestCase):
    def test_two_owners_hold_the_company_only_the_other_one_is_a_conflict(self):
        found = app._sela_race_conflict_candidates(_snapshot('hamid', 'amy'), 'Example', 'hamid')
        self.assertEqual([(c['owner_username'], c['account_id']) for c in found], [('amy', 'acc-amy')])

    def test_the_other_owner_wins_in_either_order(self):
        found = app._sela_race_conflict_candidates(_snapshot('amy', 'hamid'), 'Example', 'hamid')
        self.assertEqual([c['owner_username'] for c in found], ['amy'])

    def test_only_own_account_is_no_conflict_candidate(self):
        self.assertEqual(app._sela_race_conflict_candidates(_snapshot('hamid'), 'Example', 'hamid'), [])

    def test_unreadable_snapshot_gives_no_candidates_instead_of_guessing(self):
        self.assertEqual(app._sela_race_conflict_candidates({}, 'Example', 'hamid'), [])
        self.assertEqual(app._sela_race_conflict_candidates({'matches': [{'accounts': None}]}, 'Example', 'hamid'), [])

    def test_every_foreign_owner_is_kept_not_just_the_first(self):
        found = app._sela_race_conflict_candidates(_snapshot('hamid', 'amy', 'kelley'), 'Example', 'hamid')
        self.assertEqual(sorted(c['owner_username'] for c in found), ['amy', 'kelley'])


if __name__ == '__main__':
    unittest.main()
