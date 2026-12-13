#!/usr/bin/env python3
"""Structural checks for the reverse-proxy templates in deploy/proxy.

Read-only. Needs no nginx or Apache binary and makes no network calls. It catches template
mistakes that would drop the limits, expose a private route, leave a public route unpublished,
or let clients set forwarding headers. It does NOT prove the proxy behaves correctly; that needs
the runtime checks in README.md.

The route list comes from routes.json (one inventory for both templates, issue #74):
  public          proxied, rate-limited in its zone, body capped where the app caps it
  legacy_proxied  proxied and rate-limited, kept from the first template (not mounted by Central)
  private         denied with 404 and never proxied
"""
import json
import re
import shlex
import sys
from pathlib import Path

PROXY = Path(__file__).resolve().parent
NGINX_ZONES = PROXY / 'nginx' / 'zones.conf'
NGINX_LOCATIONS = PROXY / 'nginx' / 'locations.conf'
APACHE_VHOST = PROXY / 'apache' / 'titan-central-vhost.conf'
ROUTES_FILE = PROXY / 'routes.json'

ROUTES = json.loads(ROUTES_FILE.read_text(encoding='utf-8'))
ZONE_RATES = ROUTES['zones']
PUBLIC_ROUTES = ROUTES['public'] + ROUTES['legacy_proxied']
PRIVATE_ROUTES = ROUTES['private']

ACCESS_PROBES = ['/v1/access/check']
PUBLIC_PROBES = [p for r in PUBLIC_ROUTES for p in r['probes']]
CALLBACK_PROBES = [p for p in PUBLIC_PROBES if p not in ACCESS_PROBES]
ADMIN_PROBES = next(r['probes'] for r in PRIVATE_ROUTES if r['prefix'] == '/v1/admin/')
# Served by the same Node process as the public routes, so the proxy is the only barrier (issue #74).
METRICS_PROBES = next(r['probes'] for r in PRIVATE_ROUTES if r['prefix'] == '/metrics')
INTERNAL_PROBES = next(r['probes'] for r in PRIVATE_ROUTES if r['prefix'] == '/internal/')
PRIVATE_PROBES = [p for r in PRIVATE_ROUTES for p in r['probes']]
DENY = re.compile(r'return\s+404\s*;|deny\s+all\s*;')


def _kind(probe):
    return 'admin path' if probe.startswith('/v1/admin') else 'private path'


def strip_comments(text):
    """Drop full-line comments. The templates never use inline comments."""
    return '\n'.join('' if line.lstrip().startswith('#') else line for line in text.splitlines())


def size_bytes(value):
    """nginx size ('4k', '64K', '1m', '512') in bytes, or None."""
    m = re.fullmatch(r'(\d+)([kKmM]?)', value)
    if not m:
        return None
    return int(m.group(1)) * {'': 1, 'k': 1024, 'm': 1024 * 1024}[m.group(2).lower()]


def nginx_match(modifier, pattern, path):
    if modifier == '=':
        return path == pattern
    if modifier == '^~':
        return path.startswith(pattern)
    if modifier == '~':
        return re.search(pattern, path) is not None
    if modifier == '~*':
        return re.search(pattern, path, re.IGNORECASE) is not None
    return path.startswith(pattern)  # plain prefix location


LOCATION = re.compile(r'location\s*(=|\^~|~\*|~)?\s*(\S+)\s*\{([^{}]*)\}')


def nginx_locations(text):
    return [(m.group(1) or '', m.group(2), m.group(3)) for m in LOCATION.finditer(strip_comments(text))]


def nginx_winner(locs, path):
    """The location nginx would pick for path: exact, then longest prefix (^~ wins outright), then regex in order."""
    exact = [l for l in locs if l[0] == '=' and path == l[1]]
    if exact:
        return exact[0]
    prefixes = [l for l in locs if l[0] in ('', '^~') and path.startswith(l[1])]
    best = max(prefixes, key=lambda l: len(l[1]), default=None)
    if best and best[0] == '^~':
        return best
    for loc in locs:
        if loc[0] in ('~', '~*') and nginx_match(loc[0], loc[1], path):
            return loc
    return best


def check_nginx(zones_text, locations_text):
    errors = []
    zones = strip_comments(zones_text)
    zone_defs = re.findall(r'limit_req_zone\s+(\S+)\s+zone=(\w+):\S+\s+rate=(\S+);', zones)
    if not zone_defs:
        errors.append('nginx zones: no limit_req_zone defined')
    zone_names = set()
    for key, name, rate in zone_defs:
        zone_names.add(name)
        if key != '$binary_remote_addr':
            errors.append(f'nginx zones: {name} keyed on {key}, not on the socket address $binary_remote_addr')
        if name in ZONE_RATES and rate != ZONE_RATES[name]:
            errors.append(f'nginx zones: {name} rate is {rate}, routes.json says {ZONE_RATES[name]}')
    if zone_defs:
        for name in ZONE_RATES:
            if name not in zone_names:
                errors.append(f'nginx zones: zone {name} from routes.json is not defined')

    locs = nginx_locations(locations_text)
    if not locs:
        errors.append('nginx locations: no location blocks parsed')

    for modifier, pattern, body in locs:
        label = f'location {modifier} {pattern}'.replace('  ', ' ')
        if 'proxy_pass' in body:
            for probe in PRIVATE_PROBES:
                if nginx_match(modifier, pattern, probe):
                    errors.append(f'{label} proxies the {_kind(probe)} {probe}')
                    break
            if not re.search(r'proxy_set_header\s+X-Forwarded-For\s+\$remote_addr\s*;', body):
                errors.append(f'{label} does not overwrite X-Forwarded-For from $remote_addr')
            if re.search(r'\$http_(x_forwarded_for|forwarded)', body):
                errors.append(f'{label} passes a client-supplied forwarding header')
            if not re.search(r'proxy_set_header\s+Forwarded\s+""\s*;', body):
                errors.append(f'{label} does not clear the Forwarded header')
            if not any(nginx_winner(locs, probe) == (modifier, pattern, body) for probe in PUBLIC_PROBES):
                errors.append(f'{label} proxies no route listed in routes.json')

    for route in PUBLIC_ROUTES:
        for probe in route['probes']:
            win = nginx_winner(locs, probe)
            body = win[2] if win else ''
            if not win or 'proxy_pass' not in body:
                errors.append(f'nginx locations: public route {probe} is not proxied')
            used = [z for z in re.findall(r'limit_req\s+zone=(\w+)', body) if z in zone_names]
            if not used:
                errors.append(f'no limit_req on {probe}')
            elif route['zone'] not in used:
                errors.append(f'nginx locations: {probe} is limited by {used[0]}, routes.json says {route["zone"]}')
            if 'max_body' in route:
                found = re.findall(r'client_max_body_size\s+(\S+)\s*;', body)
                size = size_bytes(found[0]) if found else None
                if size is None or size > route['max_body']:
                    errors.append(f'nginx locations: {probe} needs client_max_body_size of at most {route["max_body"]} bytes')

    if not any(nginx_match(m, p, '/v1/admin/provision') and DENY.search(b) for m, p, b in locs):
        errors.append('nginx locations: no admin deny block (return 404 / deny all) for /v1/admin/')
    for probe in PRIVATE_PROBES:
        win = nginx_winner(locs, probe)
        if not win or 'proxy_pass' in win[2] or not DENY.search(win[2]):
            errors.append(f'nginx locations: no deny block (return 404 / deny all) for {probe}')
    return errors


def apache_directives(text):
    out = []
    for line in strip_comments(text).splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            out.append(shlex.split(line))
        except ValueError:
            out.append(['__unparseable__', line])
    return out


LOCATION_MATCH = re.compile(r'<LocationMatch\s+"([^"]+)"\s*>(.*?)</LocationMatch>', re.DOTALL)


def apache_body_limits(text):
    """(regex, LimitRequestBody bytes) for each <LocationMatch> block that sets one."""
    out = []
    for m in LOCATION_MATCH.finditer(strip_comments(text)):
        limit = re.search(r'^\s*LimitRequestBody\s+(\d+)\s*$', m.group(2), re.MULTILINE)
        if limit:
            out.append((m.group(1), int(limit.group(1))))
    return out


def check_apache(text):
    errors = []
    d = apache_directives(text)

    qos = [t for t in d if t and t[0] == 'QS_LocRequestLimitMatch' and len(t) == 3]
    if not qos:
        errors.append('apache: no QS_LocRequestLimitMatch limit directive')
    proxied = [t for t in d if t[:1] == ['ProxyPassMatch'] and len(t) >= 3]
    prefixes = [t for t in d if t[:1] == ['ProxyPass'] and len(t) >= 3]
    bodies = apache_body_limits(text)
    for route in PUBLIC_ROUTES:
        for probe in route['probes']:
            if not any(re.search(t[1], probe) for t in proxied) and not any(probe.startswith(t[1]) for t in prefixes):
                errors.append(f'apache: public route {probe} is not proxied')
            if not any(re.search(t[1], probe) for t in qos):
                errors.append(f'apache: no QS_LocRequestLimitMatch covers {probe}')
            if 'max_body' in route and not any(re.search(rx, probe) and size <= route['max_body'] for rx, size in bodies):
                errors.append(f'apache: {probe} needs LimitRequestBody of at most {route["max_body"]} bytes')

    if not any(t[:3] == ['RequestHeader', 'unset', 'X-Forwarded-For'] for t in d):
        errors.append('apache: X-Forwarded-For is not unset before proxying')
    for t in d:
        if t[:1] == ['RequestHeader'] and len(t) >= 3 and t[1] in ('append', 'add', 'merge') \
                and t[2].lower() in ('x-forwarded-for', 'forwarded', 'x-real-ip'):
            errors.append(f'apache: {t[1]} of {t[2]} keeps client-supplied forwarding headers')

    for t in prefixes:
        prefix = t[1]
        if prefix == '/':
            errors.append('apache: ProxyPass / proxies every path, including the admin API')
        for probe in PRIVATE_PROBES:
            if probe.startswith(prefix):
                errors.append(f'apache: ProxyPass {prefix} proxies the {_kind(probe)} {probe}')
                break
    for t in proxied:
        for probe in PRIVATE_PROBES:
            if re.search(t[1], probe):
                errors.append(f'apache: ProxyPassMatch {t[1]} proxies the {_kind(probe)} {probe}')
                break
        if not any(re.search(t[1], probe) for probe in PUBLIC_PROBES):
            errors.append(f'apache: ProxyPassMatch {t[1]} proxies no route listed in routes.json')
    if not any(t[:2] == ['RedirectMatch', '404'] and len(t) == 3 and re.search(t[2], '/v1/admin/provision') for t in d):
        errors.append('apache: no RedirectMatch 404 denial for /v1/admin/')
    for probe in PRIVATE_PROBES:
        if not any(t[:2] == ['RedirectMatch', '404'] and len(t) == 3 and re.search(t[2], probe) for t in d):
            errors.append(f'apache: no RedirectMatch 404 denial for {probe}')
    return errors


def main(argv):
    errors = check_nginx(NGINX_ZONES.read_text(), NGINX_LOCATIONS.read_text())
    errors += check_apache(APACHE_VHOST.read_text())
    for e in errors:
        print(e, file=sys.stderr)
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
