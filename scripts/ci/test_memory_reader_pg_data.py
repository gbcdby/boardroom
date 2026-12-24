"""Pure fixed owner lane contract; no DB, real child or subprocess test."""
import unittest
import json, os, tempfile
from unittest.mock import patch
from pathlib import Path
import linux_isolation as ci

class ReaderLane(unittest.TestCase):
    def test_roster_and_owner_admission(self):
        self.assertEqual(ci.READER_OWNER_ISSUE,(538,7255678466))
        self.assertEqual([n for _, n in ci.READER_GROUPS.values()], [4,1,1])
        self.assertEqual(list(ci.MEMORY_TESTS.values()), [16,6,14,2])
        self.assertNotIn(ci.READER_GUARD, ci.MEMORY_PROTECTED)
        command=ci.command_for(ci.READER_ENTRY)
        for path,_ in ci.READER_GROUPS.values():
            self.assertIn('node --test-reporter=tap '+path+' 2>&1 | tee ',command)
        self.assertNotIn('node --test --test-',command)
        self.assertIn('node --test --test-concurrency=1 --test-reporter=tap',ci.command_for(ci.MEMORY_ENTRY))
        self.assertEqual(ci.DATA_JOBS[ci.READER_ENTRY], 'postgres-memory-reader-data')
        workflow = (Path(__file__).resolve().parents[2]/'.github/workflows/database-ci.yml').read_text()
        self.assertIn('if preset == "memory-reader-data":\n              deny()', workflow)
        self.assertIn('(538, 7255678466): ("memory-reader-data", "memory-reader-data")', workflow)

    def test_exact_owner_and_manual(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            source, temp = root/'source', root/'temp'
            source.mkdir(); temp.mkdir()
            file = root/'event.json'
            payload = {'action':'closed','repository':{'id':1428690613},
                'sender':{'id':137158171,'login':'gbcdby'},'issue':{'number':538,'id':7255678466,
                    'state':'closed','state_reason':'completed'}}
            base = {'GITHUB_ACTIONS':'true','GITHUB_REPOSITORY':'gbcdby/boardroom','GITHUB_REPOSITORY_ID':'1428690613',
                    'GITHUB_REF':'refs/heads/main','GITHUB_ACTOR_ID':'137158171','GITHUB_ACTOR':'gbcdby',
                    'GITHUB_TRIGGERING_ACTOR':'gbcdby','GITHUB_RUN_ATTEMPT':'1','GITHUB_RUN_ID':'100',
                    'GITHUB_EVENT_PATH':str(file),'GITHUB_JOB':'postgres-memory-reader-data','GITHUB_EVENT_NAME':'issues',
                    'GITHUB_WORKSPACE':str(source),'RUNNER_TEMP':str(temp)}
            for entry in (ci.READER_ENTRY,'cleanup'):
                with patch.dict(os.environ,base,clear=True), patch.object(ci.os,'getuid',return_value=1000):
                    file.write_text(json.dumps(payload))
                    self.assertEqual(ci.hosted_context(entry),(source,temp,'100','1'))
                    for changes in ({'GITHUB_EVENT_NAME':'workflow_dispatch'},{'GITHUB_RUN_ATTEMPT':'2'},
                                    {'GITHUB_ACTOR_ID':'1'},{'GITHUB_TRIGGERING_ACTOR':'other'}):
                        with patch.dict(os.environ,changes),self.assertRaises(ci.IsolationError): ci.hosted_context(entry)
                    for other in ({'issue':payload['issue']|{'number':537}}, {'issue':payload['issue']|{'id':7255678467}},
                                  {'issue':payload['issue']|{'state':'open'}}, {'sender':{'id':1,'login':'gbcdby'}},
                                  {'issue':payload['issue']|{'number':520,'id':7248061300}}, {'inputs':{'postgres_regressions':'true'}}):
                        file.write_text(json.dumps(payload|other))
                        with self.assertRaises(ci.IsolationError): ci.hosted_context(entry)

    def sample(self):
        return ('startup:101:test:99:124\n'
                'clean:101:test\nlaunch:101:test:stdio:102\nstartup:102:stdio:101:125\n'
                'clean:102:stdio\nstartup:103:reader:102:126\nlaunch:102:stdio:reader:103\n'
                'reaped:102:stdio:reader:103:SIGTERM\nreaped:101:test:stdio:102:zero\n')

    def test_exact_stdio_graph(self):
        name = 'memory-stdio-postgres.test.ts.log'
        raw = self.sample()
        self.assertEqual(ci.reader_guard_receipt(raw.encode(),name,False),{'startups':3,'children':2,'readers':1,'attempts':0})
        for bad in [raw.replace('startup:103:reader:102','startup:103:reader:101'),
                    raw.replace('clean:102:stdio\n',''), raw+'attempt:103:reader\n',
                    raw.replace('reaped:102:stdio:reader:103:SIGTERM\n',''),
                    raw.replace('reaped:101:test:stdio:102:zero','reaped:101:test:stdio:102:SIGTERM'),
                    raw.replace('startup:103:reader:102:126\n',''),
                    raw+'startup:103:reader:102:126\n',
                    raw.replace('startup:101:test:99:124','startup:101:test:101:124'),
                    raw.replace('startup:101:test:99:124','startup:101:test:102:124'),
                    raw.replace('startup:103:reader:102:126','startup:103:reader:102:1'),
                    raw.replace('startup:101:test:99:124','startup:101:test:4194305:124'),
                    raw.replace('reader:103:SIGTERM','reader:103:SIGSEGV'),
                    'startup:103:reader:102:126\n'+raw.replace('startup:103:reader:102:126\n','')]:
            with self.assertRaises(ci.IsolationError): ci.reader_guard_receipt(bad.encode(),name,False)

    def test_exact_reader_and_runtime(self):
        for name,count in [('memory-reader-postgres.test.ts.log',6),('memory-runtime-postgres.test.ts.log',1)]:
            rows=['startup:101:test:99:124']
            for pid in range(102,102+count):
                rows += ['clean:101:test',f'launch:101:test:reader:{pid}',f'startup:{pid}:reader:101:{pid+123}',f'reaped:101:test:reader:{pid}:zero']
            self.assertEqual(ci.reader_guard_receipt(('\n'.join(rows)+'\n').encode(),name,False)['readers'],count)
            with self.assertRaises(ci.IsolationError): ci.reader_guard_receipt(('\n'.join(rows[:-4])+'\n').encode(),name,False)

    def test_canary_and_service(self):
        for name,canary,raw in [('canary-child.log',True,b'startup:100:runner:99:123\nattempt:100:runner\n'),
                                ('reader-before.log',False,b'startup:100:runner:99:124\n')]:
            self.assertEqual(ci.reader_guard_receipt(raw,name,canary)['attempts'],int(canary))
            with self.assertRaises(ci.IsolationError): ci.reader_guard_receipt(raw+b'attempt:100:runner\n',name,canary)

if __name__ == '__main__': unittest.main()
