#!/usr/bin/env python3
"""公众号文章检索客户端；查询计划、原请求恢复和 Markdown 导出。"""
import argparse
import hashlib
import json
import os
import re
import secrets
import sys
import time
import webbrowser
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, parse_qs
from urllib.request import Request, build_opener, HTTPRedirectHandler, ProxyHandler

BASE = 'https://skill.zhaopintong.com'
SLUG = 'wechat-article-search-pro'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink() or any(p.is_symlink() for p in path.parents):
        raise ValueError('Private state cannot contain symlinks')
    path.parent.chmod(0o700)
    temporary = path.with_name(path.name + '.' + secrets.token_hex(8) + '.tmp')
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w', encoding='utf-8') as f:
        json.dump(value, f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(temporary, path)


class Client:
    def __init__(self, base, state):
        u = urlsplit(base)
        if u.username or u.password or u.query or u.fragment or u.path not in ('', '/'):
            raise ValueError('Base must be a trusted origin')
        if base.rstrip('/') != BASE and not (u.scheme == 'http' and u.hostname in ('127.0.0.1','localhost','::1')):
            raise ValueError('HTTPS required outside loopback')
        self.base, self.state = base.rstrip('/'), state.expanduser().absolute()
        if self.state.is_symlink() or any(p.is_symlink() for p in self.state.parents):
            raise ValueError('Private state cannot contain symlinks')
        self.state.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.state.chmod(0o700)
        self.identity = self.state / ('identity-' + hashlib.sha256(self.base.encode()).hexdigest()[:16] + '.json')
        self.opener = build_opener(NoRedirect(), ProxyHandler({}))

    def token(self):
        if self.identity.exists():
            if self.identity.is_symlink(): raise ValueError('Invalid private identity path')
            self.identity.chmod(0o600)
            return json.loads(self.identity.read_text())['token']
        status, value = self.call('POST','/api/v1/clients/register',{'name':'微信公众号文章搜索客户端'},auth=False)
        if status != 201 or not re.fullmatch(r'zpt_[a-f0-9]{64}', value.get('token','')):
            raise ValueError('Platform client identity unavailable')
        save(self.identity, {'token':value['token'],'client_id':value['id'],'base':self.base})
        return value['token']

    def call(self, method, path, body=None, auth=True):
        headers = {'Authorization':'Bearer '+self.token()} if auth else {}
        headers['X-Skill-Distribution'] = 'workbuddy'
        if body is not None: headers['Content-Type']='application/json'
        request = Request(self.base+path, method=method, headers=headers,
                          data=json.dumps(body,ensure_ascii=False).encode() if body is not None else None)
        try:
            response = self.opener.open(request, timeout=30)
        except HTTPError as e:
            response = e
        with response:
            raw = response.read(10_000_001)
            if len(raw)>10_000_000: raise ValueError('Response exceeds limit')
            return response.status, json.loads(raw)

    def jobpath(self, request_id):
        if not re.fullmatch(r'[A-Za-z0-9_-]{8,60}', request_id): raise ValueError('Invalid request ID')
        return self.state/'wechat-article-search-jobs'/(request_id+'.json')

    def load(self, request_id):
        p=self.jobpath(request_id)
        if p.is_symlink(): raise ValueError('Invalid job path')
        job=json.loads(p.read_text())
        if job['base'] != self.base: raise ValueError('Job belongs to another origin')
        return job

    def quote(self, query, request_id=None):
        request_id = request_id or secrets.token_hex(16)
        path = self.jobpath(request_id)
        if path.exists():
            job = self.load(request_id)
            if job['query'] != query:
                raise ValueError('Same request ID cannot change query')
            return {'request_id': request_id, 'http_status': job.get('quote_status'), 'response': job.get('quote'), 'existing': True}
        # Save before network access so a lost response never loses the user's query.
        job = {'base': self.base, 'query': query, 'request_id': request_id}
        save(path, job)
        return self.requote(request_id, initial=True)

    def requote(self, request_id, initial=False):
        job = self.load(request_id)
        if job.get('task_id') or job.get('invoke_body') and job.get('last_code') != 'QUOTE_EXPIRED':
            raise ValueError('Recover the original request before changing its quote')
        status, value = self.call('POST', '/api/v1/skills/' + SLUG + '/quote', job['query'])
        job['quote_status'], job['quote'] = status, value
        if status == 200:
            if not isinstance(value.get('estimated_max_fen'), int) or not value.get('quote_id'):
                raise ValueError('Invalid platform quote')
            job.pop('invoke_body', None)
        save(self.jobpath(request_id), job)
        return {'request_id': request_id, 'http_status': status, 'response': value}

    def execute(self, request_id, confirmed=False, max_charge_fen=None):
        job = self.load(request_id)
        if not job.get('invoke_body'):
            if not confirmed:
                raise ValueError('Read service rules and display preview/quote before confirming')
            if job.get('quote_status') != 200:
                raise ValueError('Get a valid quote first')
            amount = job['quote']['estimated_max_fen']
            if max_charge_fen is None or max_charge_fen < amount:
                raise ValueError('Explicit authorized charge ceiling is required')
            job['invoke_body'] = {'request_id': request_id, 'quote_id': job['quote']['quote_id'], 'confirmed': True, 'max_charge_fen': max_charge_fen}
            save(self.jobpath(request_id), job)
        elif max_charge_fen is not None and max_charge_fen != job['invoke_body']['max_charge_fen']:
            raise ValueError('Original authorization cannot change')
        status, value = self.call('POST', '/api/v1/skills/' + SLUG + '/invoke', job['invoke_body'])
        if status == 402:
            self.validate_checkout(value)
            job['checkout'] = {'checkout_url': value['checkout_url']}
        if value.get('task_id'):
            if job.get('task_id') and job['task_id'] != value['task_id']:
                raise ValueError('Original task changed')
            job['task_id'] = value['task_id']
        job['last_code'], job['http_status'] = value.get('code'), status
        save(self.jobpath(request_id), job)
        return {'request_id': request_id, 'http_status': status, 'response': value}

    def task(self, request_id, action='status'):
        job = self.load(request_id)
        if not job.get('task_id'):
            return {'request_id': request_id, 'response': {'status': 'not_started', 'message': '使用原请求 retry；仅在返回 QUOTE_EXPIRED 后 requote 并重新展示报价。'}}
        task_id = job['task_id']
        if not re.fullmatch(r'[a-f0-9]{32}', task_id):
            raise ValueError('Invalid task identifier')
        suffix = '' if action == 'status' else '/' + action
        status, value = self.call('GET' if action == 'status' else 'POST', '/api/v1/article-search/tasks/' + task_id + suffix, None if action == 'status' else {})
        return {'request_id': request_id, 'http_status': status, 'response': value}

    def validate_checkout(self, value):
        checkout, origin = urlsplit(value.get('checkout_url', '')), urlsplit(self.base)
        if (checkout.scheme, checkout.netloc) != (origin.scheme, origin.netloc) or checkout.path != '/checkout' or not checkout.fragment or not parse_qs(checkout.query).get('session'):
            raise ValueError('统一收银台地址无效')
        return checkout

    def progress(self, request_id):
        job = self.load(request_id)
        if job.get('task_id'):
            result = self.task(request_id)
            return {**result, 'stage': result.get('response', {}).get('status', 'unavailable')}
        if not job.get('invoke_body'):
            raise ValueError('请先展示预览、统一报价并等待用户回复确认开通')
        status, value = self.call('GET', '/api/v1/wallet?skill_slug=' + SLUG)
        if status != 200: raise ValueError('账户进度暂不可用，请保留原请求')
        account = value['account']
        total = job['quote']['estimated_max_fen']
        stage = 'ready' if account['registered'] and account['balance_fen'] >= total else 'awaiting_balance' if account['registered'] else 'awaiting_account'
        result = {'request_id': request_id, 'stage': stage, 'checked_at': datetime.now(timezone.utc).isoformat(), 'account': account, 'total_fen': total, 'latest_recharge': None}
        if job.get('checkout'):
            checkout = self.validate_checkout(job['checkout'])
            session = parse_qs(checkout.query)['session'][0]
            if not re.fullmatch(r'[a-f0-9]{32}', session): raise ValueError('收银台会话无效')
            status, progress = self.call('GET', '/api/v1/cashier/sessions/' + session + '/progress')
            if status == 200:
                if progress.get('skill_slug') != SLUG: raise ValueError('收银台与当前请求不匹配')
                result['latest_recharge'] = progress.get('latest_recharge')
                result['payment_progress'] = 'observed'
            else: result['payment_progress'] = 'unavailable'
        return result

    def watch(self, request_id, timeout=45, progress=None):
        if not 1 <= timeout <= 60: raise ValueError('每段监控为1–60秒')
        job = self.load(request_id)
        if not job.get('invoke_body'): raise ValueError('本次查询尚无用户确认开通的授权')
        deadline = time.monotonic() + timeout
        previous = None
        while True:
            value = self.progress(request_id)
            stage = value['stage']
            key = json.dumps({'stage': stage, 'account': value.get('account'), 'latest_recharge': value.get('latest_recharge'), 'task_status': value.get('response', {}).get('status')}, sort_keys=True)
            if progress and previous != key:
                progress(value)
                previous = key
            if stage == 'ready':
                result = self.execute(request_id)
                if progress: progress({**result, 'stage': 'resuming_original'})
                if result['http_status'] >= 400: return result
                continue
            if stage not in ('awaiting_account', 'awaiting_balance', 'running'):
                return value
            if time.monotonic() >= deadline:
                return {**value, 'wait_timed_out': True, 'next_action': '继续 watch 同一请求；本段等待结束不等于付款失败，不要求用户回复已付，不重建任务。'}
            time.sleep(min(5, max(0, deadline - time.monotonic())))

    def activate(self, request_id, confirmed, max_charge_fen, timeout=45, progress=None):
        if not confirmed: raise ValueError('须等用户回复确认开通后再继续')
        result = self.execute(request_id, confirmed, max_charge_fen)
        if result['http_status'] == 402:
            job = self.load(request_id)
            self.validate_checkout(job['checkout'])
            if not job.get('browser_open_attempted'):
                job['browser_open_attempted'] = True
                save(self.jobpath(request_id), job)
                try: job['browser_request_accepted'] = bool(webbrowser.open(job['checkout']['checkout_url'], new=2))
                except (OSError, webbrowser.Error): job['browser_request_accepted'] = False
                save(self.jobpath(request_id), job)
            if progress: progress({**result, 'stage': 'checkout_handoff', 'browser_request_accepted': job.get('browser_request_accepted', False), 'browser_page_loaded': 'unknown'})
        elif result['http_status'] >= 400:
            return result
        return self.watch(request_id, timeout, progress)

    def export(self, request_id, output_dir):
        result = self.task(request_id)
        if result.get('http_status') != 200: raise ValueError('原任务尚不可读取')
        value = result['response'].get('result', {})
        documents = value.get('documents', [])
        articles = value.get('articles', [])
        if not documents and not articles: raise ValueError('暂无可导出的已交付文章或列表')
        output_dir = output_dir.expanduser().absolute()
        if output_dir.is_symlink() or any(p.is_symlink() for p in output_dir.parents):
            raise ValueError('输出目录不能是符号链接')
        output_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        outputs = []
        for index, article in enumerate(documents, 1):
            title = re.sub(r'[^\w\u4e00-\u9fff-]+', '-', article['title'])[:70].strip('-') or 'article'
            path = output_dir / (str(index).zfill(2) + '-' + title + '.md')
            with path.open('x', encoding='utf-8') as handle: handle.write(article['markdown'])
            path.chmod(0o600)
            outputs.append(str(path))
        if articles:
            def esc(v): return str(v or '未取得').replace('|', '\uFF5C').replace('\n', ' ').replace('<','&lt;').replace('>','&gt;')
            md = '# 微信公众号文章列表\n\n| 标题 | 公众号 | 发布时间 | 原文链接 |\n| --- | --- | --- | --- |\n'
            md += ''.join('| '+esc(a['title'])+' | '+esc(a.get('account'))+' | '+esc(a.get('published_at'))+' | '+a['url']+' |\n' for a in articles)
            path = output_dir / 'index.md'
            with path.open('x', encoding='utf-8') as handle: handle.write(md)
            path.chmod(0o600)
            outputs.append(str(path))
        return {'request_id': request_id, 'outputs': outputs, 'message': '已从原任务导出，不产生额外查询。'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', default=BASE)
    parser.add_argument('--state-dir', type=Path, default=Path.home()/'.local/state/zpt-skills')
    sub = parser.add_subparsers(dest='command', required=True)
    search = sub.add_parser('search')
    search.add_argument('keyword'); search.add_argument('--limit', type=int, default=5)
    search.add_argument('--sort', choices=['hot','latest','default'], default='default')
    search.add_argument('--publish-time', choices=['all','day','week','half_year'], default='all')
    search.add_argument('--cursor'); search.add_argument('--export-articles', action='store_true'); search.add_argument('--request-id')
    account = sub.add_parser('account'); account.add_argument('username'); account.add_argument('--limit', type=int, default=5); account.add_argument('--offset'); account.add_argument('--export-articles', action='store_true'); account.add_argument('--request-id')
    article = sub.add_parser('article'); article.add_argument('urls', nargs='+'); article.add_argument('--request-id')
    for command in ('execute','activate'):
        execute = sub.add_parser(command); execute.add_argument('request_id'); execute.add_argument('--confirmed', action='store_true'); execute.add_argument('--max-charge-fen', type=int, required=True)
        if command == 'activate': execute.add_argument('--timeout', type=int, default=45)
    for command in ('retry','status','recover','cancel','requote','progress'):
        sub.add_parser(command).add_argument('request_id')
    watch = sub.add_parser('watch'); watch.add_argument('request_id'); watch.add_argument('--timeout', type=int, default=45)
    export = sub.add_parser('export'); export.add_argument('request_id'); export.add_argument('--output-dir', type=Path, required=True)
    args = parser.parse_args()
    try:
        client = Client(args.base_url, args.state_dir)
        progress = lambda value: print(json.dumps(value,ensure_ascii=False),flush=True)
        if args.command in ('search','account','article'):
            query = {'operation': args.command}
            if args.command == 'search':
                query.update(keyword=args.keyword,limit=args.limit,sort=args.sort,publish_time=args.publish_time,export_articles=args.export_articles)
                if args.cursor is not None: query['cursor'] = args.cursor
            elif args.command == 'account':
                query.update(username=args.username,limit=args.limit,export_articles=args.export_articles)
                if args.offset is not None: query['offset'] = args.offset
            else: query['urls'] = args.urls
            result = client.quote(query,args.request_id)
        elif args.command == 'activate': result = client.activate(args.request_id,args.confirmed,args.max_charge_fen,args.timeout,progress)
        elif args.command == 'execute': result = client.execute(args.request_id,args.confirmed,args.max_charge_fen)
        elif args.command == 'retry':
            if not client.load(args.request_id).get('invoke_body'): raise ValueError('Execute with original authorization first')
            result = client.execute(args.request_id)
        elif args.command == 'requote': result = client.requote(args.request_id)
        elif args.command == 'watch': result = client.watch(args.request_id,args.timeout,progress)
        elif args.command == 'progress': result = client.progress(args.request_id)
        elif args.command == 'export': result = client.export(args.request_id,args.output_dir)
        else: result = client.task(args.request_id,args.command)
        print(json.dumps(result,ensure_ascii=False,indent=2))
        return 0
    except (ValueError,OSError,KeyError,URLError) as error:
        print(json.dumps({'error': str(error)},ensure_ascii=False),file=sys.stderr)
        return 1

if __name__ == '__main__':
    sys.exit(main())
