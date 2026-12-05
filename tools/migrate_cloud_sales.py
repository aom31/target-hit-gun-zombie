#!/usr/bin/env python3
"""Moves the money out of the public /games in Firebase into /sales (admins only).

Hubs on firmware from before this change uploaded every game with charged, price and
each player's price, and /games can be read by anyone. Run this once after publishing
the new firebase/database.rules.json (with "sales") and flashing the new hub firmware.

Signs in with the hub's Firebase account (role "hub" may write /games and /sales).
Dry run by default; add --apply to write.

  python3 tools/migrate_cloud_sales.py --email hub@yourshop.com           # show what changes
  python3 tools/migrate_cloud_sales.py --email hub@yourshop.com --apply   # do it
"""

import argparse
import getpass
import json
import sys
import urllib.parse
import urllib.request


API_KEY = 'AIzaSyBIeCp8A9EeDh6qO-pX9LZwV195xU82Af0'  # src/hub/cloud_config.h kApiKey
DB_URL = 'https://v1-hit-detection-gun-default-rtdb.asia-southeast1.firebasedatabase.app'
CHUNK = 100  # games per write


def call(method, url, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method, headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read() or b'null')
    except urllib.error.HTTPError as err:
        sys.exit(f'{method} {url.split("?")[0]}: HTTP {err.code} {err.read().decode(errors="replace")}')


def players_of(game):
    players = game.get('players') or []
    if isinstance(players, dict):  # Firebase stores arrays with gaps as objects
        return sorted(((int(k), v) for k, v in players.items()), key=lambda kv: kv[0])
    return list(enumerate(players))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--email', required=True, help="the hub's Firebase account")
    ap.add_argument('--db', default=DB_URL)
    ap.add_argument('--apply', action='store_true', help='write the changes (default: dry run)')
    args = ap.parse_args()

    password = getpass.getpass(f'Password for {args.email}: ')
    auth = call('POST', f'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key={API_KEY}',
                {'email': args.email, 'password': password, 'returnSecureToken': True})
    token = urllib.parse.quote(auth['idToken'])
    db = args.db.rstrip('/')

    games = call('GET', f'{db}/games.json?auth={token}') or {}
    updates = {}
    moved = 0
    for key, game in sorted(games.items()):
        if not isinstance(game, dict):
            continue
        players = players_of(game)
        has_money = 'charged' in game or 'price' in game or any(isinstance(p, dict) and 'price' in p for _, p in players)
        if not has_money:
            continue
        moved += 1
        updates[f'sales/{key}'] = {
            'charged': bool(game.get('charged', False)),
            'price': game.get('price', 0) or 0,
            'prices': [(p.get('price', 0) if isinstance(p, dict) else 0) or 0 for _, p in players],
        }
        updates[f'games/{key}/charged'] = None
        updates[f'games/{key}/price'] = None
        for i, p in players:
            if isinstance(p, dict) and 'price' in p:
                updates[f'games/{key}/players/{i}/price'] = None

    print(f'{len(games)} games in /games, {moved} still carry prices')
    if not moved:
        return
    if not args.apply:
        sample = next(k for k in updates if k.startswith('sales/'))
        print(f'e.g. {sample} = {json.dumps(updates[sample])}')
        print('Dry run: add --apply to write.')
        return

    # One multi-path PATCH per chunk: each game's sale and its stripped fields go together.
    keys = sorted({k.split('/')[1] for k in updates})
    for start in range(0, len(keys), CHUNK):
        part = set(keys[start:start + CHUNK])
        body = {k: v for k, v in updates.items() if k.split('/')[1] in part}
        call('PATCH', f'{db}/.json?auth={token}', body)
        print(f'  moved {min(start + CHUNK, len(keys))}/{len(keys)}')
    print('Done.')


if __name__ == '__main__':
    main()
