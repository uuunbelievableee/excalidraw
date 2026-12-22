"""Small macOS Keychain adapter. No secret-bearing argv, files, logs, or cloud calls."""
from __future__ import annotations
import argparse
import ctypes
import getpass
import re
import subprocess
import sys
from typing import Callable

SERVICE = b'com.ai-builder.excalidraw.l1.credentials.v1'
SANDBOX_SCOPE = 'openlabs:2026-12-14T18:35:59.828644+00:00'
PREVIEW_ORIGIN = 'https://excalidraw-git-deliver-l1-course-native-zero-cost-unbelievable1.vercel.app'
KINDS = ('lab-token', 'board-access-key', 'gateway-password', 'code-server-password')

class CredentialError(RuntimeError):
    """Only a safe fixed reason code; never retain the credential or OS message."""

class MacKeychain:
    def __init__(self):
        if sys.platform != 'darwin':raise CredentialError('keychain_requires_macos')
        self.security=ctypes.CDLL('/System/Library/Frameworks/Security.framework/Security')
        self.core=ctypes.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
        pointer=ctypes.c_void_p;u32=ctypes.c_uint32
        for name,args in {
            'SecKeychainFindGenericPassword':[pointer,u32,ctypes.c_char_p,u32,ctypes.c_char_p,ctypes.POINTER(u32),ctypes.POINTER(pointer),ctypes.POINTER(pointer)],
            'SecKeychainAddGenericPassword':[pointer,u32,ctypes.c_char_p,u32,ctypes.c_char_p,u32,pointer,ctypes.POINTER(pointer)],
            'SecKeychainItemModifyAttributesAndData':[pointer,pointer,u32,pointer],
            'SecKeychainItemFreeContent':[pointer,pointer],
            'SecKeychainItemDelete':[pointer],
        }.items():
            fn=getattr(self.security,name);fn.argtypes=args;fn.restype=ctypes.c_int32
        self.core.CFRelease.argtypes=[pointer];self.core.CFRelease.restype=None
    @staticmethod
    def check(status):
        if status:raise CredentialError('keychain_permission_or_operation_failed')
    def get(self,account):
        account=account.encode();size=ctypes.c_uint32();data=ctypes.c_void_p()
        status=self.security.SecKeychainFindGenericPassword(None,len(SERVICE),SERVICE,len(account),account,ctypes.byref(size),ctypes.byref(data),None)
        if status==-25300:return None  # Missing only; denied/locked/cancelled must fail closed.
        self.check(status)
        try:
            if size.value>8192:raise CredentialError('stored_credential_invalid')
            try:return ctypes.string_at(data,size.value).decode('utf-8')
            except UnicodeError:raise CredentialError('stored_credential_invalid') from None
        finally:self.security.SecKeychainItemFreeContent(None,data)
    def _item(self,account):
        account=account.encode();item=ctypes.c_void_p()
        status=self.security.SecKeychainFindGenericPassword(None,len(SERVICE),SERVICE,len(account),account,None,None,ctypes.byref(item))
        if status==-25300:return None
        self.check(status);return item
    def put(self,account,value):
        account_bytes=account.encode();raw=value.encode();buffer=ctypes.create_string_buffer(raw)
        status=self.security.SecKeychainAddGenericPassword(None,len(SERVICE),SERVICE,len(account_bytes),account_bytes,len(raw),buffer,None)
        if status==-25299:
            item=self._item(account)
            if item is None:raise CredentialError('keychain_item_changed')
            try:self.check(self.security.SecKeychainItemModifyAttributesAndData(item,None,len(raw),buffer))
            finally:self.core.CFRelease(item)
        else:self.check(status)
        ctypes.memset(buffer,0,len(buffer))
    def delete(self,account):
        item=self._item(account)
        if item is None:return
        try:self.check(self.security.SecKeychainItemDelete(item))
        finally:self.core.CFRelease(item)

def account(kind,scope):
    if kind not in KINDS or not isinstance(scope,str) or not 1<=len(scope)<=300 or any(ord(c)<33 or ord(c)>126 for c in scope):
        raise CredentialError('credential_scope_invalid')
    return kind+'|'+scope

def validate(kind,value):
    if not isinstance(value,str):raise CredentialError('credential_invalid')
    if kind=='lab-token':valid=value.startswith('plk_') and 4<len(value)<=512 and not any(c.isspace() for c in value)
    elif kind=='board-access-key':valid=re.fullmatch(r'[a-f0-9]{64}',value) is not None
    else:valid=re.fullmatch(r'[A-Za-z0-9_-]{32,256}',value) is not None
    if not valid:raise CredentialError('credential_invalid')
    return value

def load(kind,scope,*,backend=None):
    key=account(kind,scope);value=(backend or MacKeychain()).get(key)
    return None if value is None else validate(kind,value)

def store(kind,value,scope,*,backend=None):
    key=account(kind,scope);validate(kind,value);(backend or MacKeychain()).put(key,value)

def forget(kind,scope,*,backend=None):
    (backend or MacKeychain()).delete(account(kind,scope))

def obtain_lab_token(*,backend=None,prompt=None):
    backend=backend or MacKeychain()
    value=load('lab-token',SANDBOX_SCOPE,backend=backend)
    if value is not None:return value
    value=validate('lab-token',(prompt or getpass.getpass)('Lab Token (hidden input; saved to macOS Keychain): '))
    store('lab-token',value,SANDBOX_SCOPE,backend=backend)
    return value

def copy_value(value,*,notify:Callable[[],None]):
    # The caller must first validate both kind and scope. Passwords are never argv.
    subprocess.run(['/usr/bin/pbcopy'],input=value.encode(),check=True)
    if subprocess.run(['/usr/bin/pbpaste'],capture_output=True,check=True).stdout!=value.encode():
        raise CredentialError('clipboard_verification_failed')
    notify()

def copy_saved(kind,scope,*,notify,backend=None):
    value=load(kind,scope,backend=backend)
    if value is None:raise CredentialError('credential_not_saved')
    copy_value(value,notify=notify)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['store','copy'])
    parser.add_argument('kind',choices=KINDS)
    parser.add_argument('--scope',help='Nonsecret exact environment scope; required for gateway passwords')
    args=parser.parse_args()
    scope=args.scope or (PREVIEW_ORIGIN if args.kind=='board-access-key' else SANDBOX_SCOPE)
    if args.kind=='gateway-password' and not args.scope:parser.error('gateway password requires the exact local environment or current run scope')
    try:
        if args.action=='store':
            value=getpass.getpass('Credential (hidden input): ')
            store(args.kind,value,scope);value=''
            print('KEYCHAIN_STORED: value not displayed.')
        else:
            from openlabs_experiment_controller import _notify_operator
            label={'lab-token':'Lab Token','board-access-key':'白板访问密钥','gateway-password':'网关密码','code-server-password':'code-server 密码'}[args.kind]
            copy_saved(args.kind,scope,notify=lambda:_notify_operator('L1：凭证已复制','仅在对应的'+label+'输入框粘贴；不要发到聊天。'))
            print('KEYCHAIN_COPIED: clipboard verified; value not displayed.')
        return 0
    except Exception:
        print('KEYCHAIN_OPERATION_FAILED: check macOS permission/unlock; no credential was logged.',file=sys.stderr)
        return 1

if __name__=='__main__':raise SystemExit(main())
