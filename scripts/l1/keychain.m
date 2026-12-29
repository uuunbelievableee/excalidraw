// macOS only. One project-specific item. No enumeration, update or delete.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 3) return 1;
        const int fd = atoi(argv[2]);
        struct stat info;
        if (fd < 3 || fstat(fd, &info) != 0 || !S_ISSOCK(info.st_mode)) return 1;
        NSFileHandle *channel = [[NSFileHandle alloc] initWithFileDescriptor:fd];
        NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:
                          @"Library/Keychains/login.keychain-db"];
        if (![[NSFileManager defaultManager] fileExistsAtPath:path]) return 1;
        SecKeychainRef keychain = NULL;
        if (SecKeychainOpen(path.fileSystemRepresentation, &keychain) != errSecSuccess)
            return 1;
        id login = CFBridgingRelease(keychain);
        NSMutableDictionary *query = [@{
            (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
            (__bridge id)kSecAttrService: @"live.openlabs.builder.excalidraw-l1-redo.20261229",
            (__bridge id)kSecAttrAccount: @"lab"
        } mutableCopy];
        if (strcmp(argv[1], "add") == 0) {
            NSData *input = [channel readDataToEndOfFile];
            if (!input.length || input.length > 4096) return 1;
            query[(__bridge id)kSecUseKeychain] = login;
            query[(__bridge id)kSecAttrLabel] = @"AI Builder L1 Redo · OpenLabs";
            query[(__bridge id)kSecValueData] = input;
            return SecItemAdd((__bridge CFDictionaryRef)query, NULL) == errSecSuccess ? 0 : 1;
        }
        if (strcmp(argv[1], "read") != 0) return 1;
        query[(__bridge id)kSecMatchSearchList] = @[login];
        query[(__bridge id)kSecReturnData] = @YES;
        query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
        if (status == errSecItemNotFound) return 44;
        if (status != errSecSuccess) return 1;
        NSData *value = CFBridgingRelease(result);
        if (!value.length || value.length > 4096) return 1;
        [channel writeData:value];
        return 0;
    }
}
