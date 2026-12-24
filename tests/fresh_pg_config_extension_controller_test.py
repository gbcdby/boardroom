"""Pure preflight checks; real controller/native tests are separate."""
import json
import copy
from pathlib import Path
import sys
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"scripts"))
import fresh_pg_allocator as f
import fresh_pg_config_extension_controller as c
import fresh_pg_config_extension_plan as p
from fresh_pg_config_extension_plan_test import pending, readback, val, binding

class ControllerTests(unittest.TestCase):
    def test_stage_cursor_and_exact_durable_history(self):
        v=pending()
        cur=c._cursor(v)
        self.assertEqual(cur['state'],'commit-pending')
        self.assertEqual(cur['pending'],{'attempt':1,'phase':'commit-pending'})
        self.assertIsNone(cur['receipt'])
        self.assertEqual(c._plan_from(cur).raw,v.raw)
        u=p.mark_unknown(v,1)
        self.assertEqual(c._cursor(u)['state'],'unknown')
        for result,state in ((False,'prior-proved'),(True,'verified')):
            resolved=p.classify_readback(u,1,readback(u,result));cursor=c._cursor(resolved)
            self.assertEqual(cursor['state'],state)
            self.assertIsNone(cursor['pending'])
            self.assertEqual(c._plan_from(cursor).raw,resolved.raw)
            if result:
                self.assertEqual(cursor['receiptRef']['sha256'],f.digest(cursor['receipt']))
                self.assertEqual(cursor['receiptRef']['bytes'],len(f.canonical(cursor['receipt'])))
            else:self.assertIsNone(cursor['receiptRef'])
            for key,value in [('state','unknown'),('pending',{}),('bindingDigest','0'*64),('planDigest','0'*64),('receiptRef',{})]:
                bad=copy.deepcopy(cursor);bad[key]=value
                with self.subTest(key=key),self.assertRaises((f.Blocked,ValueError)):c._plan_from(bad)
    def test_held_native_scope_not_caller_object(self):
        for entry in (c.extend,c.reconcile,c.resume):
            with self.assertRaisesRegex(f.Blocked,'f4_exact_held_provider_required'):entry({},None,None,'pure')
    def test_capacity_reserves_later_journal(self):
        c._capacity({'synthetic':'x'*1000})
        self.assertLess(c.CURSOR_RESERVE+c.C_JOURNAL_RESERVE,f.MAX_LEDGER)
        with self.assertRaisesRegex(f.Blocked,'f4_extension_ledger_capacity'):c._capacity({'synthetic':'x'*(f.MAX_LEDGER-c.C_JOURNAL_RESERVE)})
    def test_stats_refresh_and_strict_native_absence_shape(self):
        class Session:
            def __init__(self,rows):self.answer=rows;self.calls=[]
            def value(self,q):self.calls.append(q);return 1
            def rows(self,q):self.calls.append(q);return self.answer
        old={'pid':123,'backendStart':'old'}
        session=Session([]);self.assertEqual(c._old_absent_fresh(session,old),[])
        self.assertIn('pg_stat_clear_snapshot()',session.calls[0]);self.assertIn('WHERE pid=123',session.calls[1])
        for rows in ([{'pid':123,'backend_start':'old'}],[{'pid':124,'backend_start':'new'}],[{'pid':123,'backend_start':True}]):
            with self.assertRaises(f.Blocked):c._old_absent_fresh(Session(rows),old)
        self.assertEqual(c._old_absent_fresh(Session([{'pid':123,'backend_start':'new'}]),old),[{'pid':123,'backend_start':'new'}])

if __name__=='__main__':unittest.main()
