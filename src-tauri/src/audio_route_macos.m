#import <CoreAudio/CoreAudio.h>
#import <CoreFoundation/CoreFoundation.h>
#import <Foundation/Foundation.h>
#import <dispatch/dispatch.h>

extern void nocta_on_macos_audio_output_changed(
    bool previous_removed,
    bool previous_was_headphone,
    const char *previous_name,
    const char *current_name
);

// 所有全局状态与 CoreAudio 属性回调严格串行化在 g_audio_route_queue 上，消除 ARC / 标量并发竞态
static dispatch_queue_t g_audio_route_queue = nil;
static AudioDeviceID g_last_device_id = kAudioObjectUnknown;
static BOOL g_last_was_headphone = NO;
static NSString *g_last_device_name = nil;
static UInt32 g_last_data_source = 0;
static BOOL g_last_jack_connected = NO;
static AudioDeviceID g_observed_device_id = kAudioObjectUnknown;
static AudioObjectPropertyListenerBlock g_data_source_block = nil;
static AudioObjectPropertyListenerBlock g_jack_connected_block = nil;
static AudioObjectPropertyListenerBlock g_default_device_block = nil;

static NSString *nocta_get_device_name(AudioDeviceID deviceId) {
    if (deviceId == kAudioObjectUnknown) return @"";
    CFStringRef nameRef = NULL;
    UInt32 size = sizeof(nameRef);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyDeviceNameCFString,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(deviceId, &addr, 0, NULL, &size, &nameRef) == noErr && nameRef != NULL) {
        NSString *name = [(__bridge_transfer NSString *)nameRef copy];
        return name ?: @"";
    }
    return @"";
}

static UInt32 nocta_get_device_transport(AudioDeviceID deviceId) {
    if (deviceId == kAudioObjectUnknown) return 0;
    UInt32 transport = 0;
    UInt32 size = sizeof(transport);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyTransportType,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(deviceId, &addr, 0, NULL, &size, &transport) == noErr) {
        return transport;
    }
    return 0;
}

static UInt32 nocta_get_output_data_source(AudioDeviceID deviceId) {
    if (deviceId == kAudioObjectUnknown) return 0;
    UInt32 source = 0;
    UInt32 size = sizeof(source);
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyDataSource,
        kAudioObjectPropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectHasProperty(deviceId, &addr) &&
        AudioObjectGetPropertyData(deviceId, &addr, 0, NULL, &size, &source) == noErr) {
        return source;
    }
    return 0;
}

static BOOL nocta_query_jack_connected(AudioDeviceID deviceId, BOOL *outHasProperty) {
    if (outHasProperty) *outHasProperty = NO;
    if (deviceId == kAudioObjectUnknown) return NO;
    AudioObjectPropertyAddress addr = {
        kAudioDevicePropertyJackIsConnected,
        kAudioObjectPropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (!AudioObjectHasProperty(deviceId, &addr)) {
        return NO;
    }
    UInt32 connected = 0;
    UInt32 size = sizeof(connected);
    if (AudioObjectGetPropertyData(deviceId, &addr, 0, NULL, &size, &connected) == noErr) {
        if (outHasProperty) *outHasProperty = YES;
        return connected != 0;
    }
    return NO;
}

static AudioDeviceID nocta_get_default_output_device(void) {
    AudioDeviceID deviceId = kAudioObjectUnknown;
    UInt32 size = sizeof(deviceId);
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &deviceId) == noErr) {
        return deviceId;
    }
    return kAudioObjectUnknown;
}

static BOOL nocta_is_device_present(AudioDeviceID targetId) {
    if (targetId == kAudioObjectUnknown) return NO;
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &addr, 0, NULL, &size) != noErr || size == 0) {
        return NO;
    }
    UInt32 count = size / sizeof(AudioDeviceID);
    AudioDeviceID *devices = (AudioDeviceID *)malloc(size);
    if (!devices) return NO;
    BOOL found = NO;
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, devices) == noErr) {
        for (UInt32 i = 0; i < count; i++) {
            if (devices[i] == targetId) {
                found = YES;
                break;
            }
        }
    }
    free(devices);
    return found;
}

static BOOL nocta_name_indicates_headset_or_dac(NSString *name) {
    if (!name || name.length == 0) return NO;
    NSString *lower = [name lowercaseString];
    NSArray<NSString *> *keywords = @[
        @"headphone", @"headset", @"earphone", @"earbud", @"airpods",
        @"dac", @"dongle", @"usb-c", @"type-c", @"usb audio",
        @"耳机", @"头戴", @"耳麦", @"小尾巴"
    ];
    for (NSString *kw in keywords) {
        if ([lower containsString:kw]) {
            return YES;
        }
    }
    return NO;
}

static BOOL nocta_is_headphone_device(AudioDeviceID deviceId, UInt32 dataSource, NSString *deviceName) {
    if (deviceId == kAudioObjectUnknown) return NO;
    UInt32 transport = nocta_get_device_transport(deviceId);
    if (transport == kAudioDeviceTransportTypeBluetooth ||
        transport == kAudioDeviceTransportTypeBluetoothLE) {
        return YES;
    }
    // 内置声卡插入 3.5mm 耳机时 dataSource 为 'hdpn' (0x6864706E)
    if (dataSource == 'hdpn') {
        return YES;
    }
    BOOL hasJackProp = NO;
    BOOL jackConnected = nocta_query_jack_connected(deviceId, &hasJackProp);
    BOOL isJackEligibleTransport =
        (transport == kAudioDeviceTransportTypeBuiltIn ||
         transport == kAudioDeviceTransportTypeUSB);
    if (isJackEligibleTransport && hasJackProp && jackConnected && dataSource != 'ispk') {
        return YES;
    }
    if (transport == kAudioDeviceTransportTypeUSB) {
        if (hasJackProp) {
            return jackConnected;
        }
        return nocta_name_indicates_headset_or_dac(deviceName);
    }
    return NO;
}

static void nocta_handle_device_output_property_change(AudioDeviceID deviceId) {
    if (deviceId != g_last_device_id) {
        return;
    }

    UInt32 newSource = nocta_get_output_data_source(deviceId);
    BOOL hasJackProp = NO;
    BOOL newJackConnected = nocta_query_jack_connected(deviceId, &hasJackProp);

    BOOL sourceChanged = (newSource != g_last_data_source);
    BOOL jackChanged = hasJackProp && (newJackConnected != g_last_jack_connected);
    if (!sourceChanged && !jackChanged) {
        return;
    }

    BOOL prevWasHeadphone = g_last_was_headphone || (g_last_data_source == 'hdpn');
    BOOL switchedToSpeaker = (newSource == 'ispk');
    BOOL jackUnplugged = jackChanged && g_last_jack_connected && !newJackConnected;

    NSString *prevName = g_last_device_name ?: @"Headphones";
    NSString *newName = nocta_get_device_name(deviceId);

    g_last_data_source = newSource;
    g_last_jack_connected = newJackConnected;
    g_last_was_headphone = nocta_is_headphone_device(deviceId, newSource, newName);
    g_last_device_name = newName;

    if (prevWasHeadphone && (switchedToSpeaker || jackUnplugged)) {
        nocta_on_macos_audio_output_changed(
            true,
            true,
            [prevName UTF8String],
            [newName UTF8String]
        );
    } else if (!prevWasHeadphone && g_last_was_headphone) {
        // 3.5mm/USB 耳机重新插入（外放 → 耳机）：不触发暂停，仅通知播放器重新绑定音频输出设备
        nocta_on_macos_audio_output_changed(
            false,
            false,
            [prevName UTF8String],
            [newName UTF8String]
        );
    }
}

static void nocta_detach_device_listeners(void) {
    if (g_observed_device_id == kAudioObjectUnknown) {
        return;
    }
    if (g_data_source_block != nil) {
        AudioObjectPropertyAddress dsAddr = {
            kAudioDevicePropertyDataSource,
            kAudioObjectPropertyScopeOutput,
            kAudioObjectPropertyElementMain
        };
        AudioObjectRemovePropertyListenerBlock(
            g_observed_device_id,
            &dsAddr,
            g_audio_route_queue,
            g_data_source_block
        );
        g_data_source_block = nil;
    }
    if (g_jack_connected_block != nil) {
        AudioObjectPropertyAddress jackAddr = {
            kAudioDevicePropertyJackIsConnected,
            kAudioObjectPropertyScopeOutput,
            kAudioObjectPropertyElementMain
        };
        AudioObjectRemovePropertyListenerBlock(
            g_observed_device_id,
            &jackAddr,
            g_audio_route_queue,
            g_jack_connected_block
        );
        g_jack_connected_block = nil;
    }
    g_observed_device_id = kAudioObjectUnknown;
}

static void nocta_attach_device_listeners(AudioDeviceID newId) {
    nocta_detach_device_listeners();
    if (newId == kAudioObjectUnknown) {
        return;
    }

    AudioObjectPropertyAddress dsAddr = {
        kAudioDevicePropertyDataSource,
        kAudioObjectPropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectHasProperty(newId, &dsAddr)) {
        AudioDeviceID capturedId = newId;
        g_data_source_block = ^(__unused UInt32 inNumberAddresses, __unused const AudioObjectPropertyAddress *inAddresses) {
            @autoreleasepool {
                nocta_handle_device_output_property_change(capturedId);
            }
        };
        if (AudioObjectAddPropertyListenerBlock(newId, &dsAddr, g_audio_route_queue, g_data_source_block) != noErr) {
            g_data_source_block = nil;
        }
    }

    AudioObjectPropertyAddress jackAddr = {
        kAudioDevicePropertyJackIsConnected,
        kAudioObjectPropertyScopeOutput,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectHasProperty(newId, &jackAddr)) {
        AudioDeviceID capturedId = newId;
        g_jack_connected_block = ^(__unused UInt32 inNumberAddresses, __unused const AudioObjectPropertyAddress *inAddresses) {
            @autoreleasepool {
                nocta_handle_device_output_property_change(capturedId);
            }
        };
        if (AudioObjectAddPropertyListenerBlock(newId, &jackAddr, g_audio_route_queue, g_jack_connected_block) != noErr) {
            g_jack_connected_block = nil;
        }
    }

    g_observed_device_id = newId;
}

static void nocta_handle_default_device_changed(void) {
    AudioDeviceID newId = nocta_get_default_output_device();
    if (newId == g_last_device_id) {
        return;
    }

    AudioDeviceID prevId = g_last_device_id;
    BOOL prevWasHeadphone = g_last_was_headphone;
    NSString *prevName = g_last_device_name ?: @"";

    BOOL prevRemoved = (prevId != kAudioObjectUnknown) && !nocta_is_device_present(prevId);
    UInt32 newSource = nocta_get_output_data_source(newId);
    NSString *newName = nocta_get_device_name(newId);
    BOOL hasJackProp = NO;
    BOOL newJackConnected = nocta_query_jack_connected(newId, &hasJackProp);

    nocta_attach_device_listeners(newId);
    g_last_device_id = newId;
    g_last_data_source = newSource;
    g_last_jack_connected = newJackConnected;
    g_last_was_headphone = nocta_is_headphone_device(newId, newSource, newName);
    g_last_device_name = newName;

    if (prevId != kAudioObjectUnknown || newId != kAudioObjectUnknown) {
        nocta_on_macos_audio_output_changed(
            prevRemoved,
            prevWasHeadphone,
            [prevName UTF8String],
            [newName UTF8String]
        );
    }
}

void nocta_start_macos_audio_route_monitor(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        g_audio_route_queue = dispatch_queue_create("com.nocta.audio-route", DISPATCH_QUEUE_SERIAL);
        dispatch_sync(g_audio_route_queue, ^{
            @autoreleasepool {
                g_last_device_id = nocta_get_default_output_device();
                g_last_data_source = nocta_get_output_data_source(g_last_device_id);
                g_last_device_name = nocta_get_device_name(g_last_device_id);
                BOOL hasJack = NO;
                g_last_jack_connected = nocta_query_jack_connected(g_last_device_id, &hasJack);
                g_last_was_headphone = nocta_is_headphone_device(
                    g_last_device_id,
                    g_last_data_source,
                    g_last_device_name
                );
                nocta_attach_device_listeners(g_last_device_id);

                AudioObjectPropertyAddress addr = {
                    kAudioHardwarePropertyDefaultOutputDevice,
                    kAudioObjectPropertyScopeGlobal,
                    kAudioObjectPropertyElementMain
                };
                g_default_device_block = ^(__unused UInt32 inNumberAddresses, __unused const AudioObjectPropertyAddress *inAddresses) {
                    @autoreleasepool {
                        nocta_handle_default_device_changed();
                    }
                };
                AudioObjectAddPropertyListenerBlock(
                    kAudioObjectSystemObject,
                    &addr,
                    g_audio_route_queue,
                    g_default_device_block
                );
            }
        });
    });
}
