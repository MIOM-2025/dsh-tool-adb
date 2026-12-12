#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用 mDNS 发现 Android 无线调试的服务端点。

Android 的「无线调试」会把两个服务广播到局域网：
  _adb-tls-pairing._tcp.local.   配对弹窗打开期间才有，端口就是配对端口
  _adb-tls-connect._tcp.local.   无线调试开着就有，端口是调试端口

有了它们就不必去猜端口。只输出 JSON，供宿主侧的 Node 代码解析。

用法:
  python3 discover.py <service_type> [timeout_s] [allowed_host ...]

输出:
  {"endpoints": [{"host": "...", "port": 12345}], "error": null}
"""
import json
import sys
import threading
import time


def discover(service_type, timeout_s, allowed_hosts):
    found = {}
    lock = threading.Lock()
    zc = browser = None
    try:
        from zeroconf import ServiceBrowser, ServiceListener, Zeroconf
    except Exception as exc:
        return [], 'zeroconf 不可用: %s' % exc

    class Listener(ServiceListener):
        def add_service(self, client, type_, name):
            try:
                info = client.get_service_info(type_, name, timeout=2000)
            except Exception:
                return
            if info is None or not 1 <= info.port <= 65535:
                return
            try:
                addresses = info.parsed_addresses()
            except Exception:
                addresses = []
            if allowed_hosts:
                addresses = [a for a in addresses if a in allowed_hosts]
            if not addresses:
                return
            with lock:
                found[name] = [(a, info.port) for a in addresses]

        def update_service(self, client, type_, name):
            self.remove_service(client, type_, name)
            self.add_service(client, type_, name)

        def remove_service(self, client, type_, name):
            with lock:
                found.pop(name, None)

    try:
        zc = Zeroconf()
        browser = ServiceBrowser(zc, service_type, Listener())
        time.sleep(max(0, timeout_s))
        with lock:
            endpoints = [{'host': host, 'port': port}
                         for name in sorted(found)
                         for host, port in found[name]]
        return endpoints, None
    except Exception as exc:
        return [], '%s: %s' % (type(exc).__name__, exc)
    finally:
        if browser is not None:
            try:
                browser.cancel()
            except Exception:
                pass
        if zc is not None:
            try:
                zc.close()
            except Exception:
                pass


def main():
    if len(sys.argv) < 2:
        print(json.dumps({'endpoints': [], 'error': 'usage: discover.py <service_type> [timeout_s] [allowed_host ...]'}))
        return 2
    service_type = sys.argv[1]
    try:
        timeout_s = float(sys.argv[2]) if len(sys.argv) > 2 else 5.0
    except ValueError:
        timeout_s = 5.0
    allowed = set(sys.argv[3:])
    endpoints, error = discover(service_type, timeout_s, allowed)
    print(json.dumps({'endpoints': endpoints, 'error': error}, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
