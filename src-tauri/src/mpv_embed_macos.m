#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <math.h>
#include <stddef.h>

static NSWindow *g_parent_window = nil;
static NSWindow *g_mpv_window = nil;
static NSTimer *g_sync_timer = nil;
static id g_change_screen_observer = nil;
static id g_resize_observer = nil;
static id g_move_observer = nil;
static id g_main_will_enter_fs_observer = nil;
static id g_main_enter_fs_observer = nil;
static id g_main_will_exit_fs_observer = nil;
static id g_main_exit_fs_observer = nil;
static id g_main_become_key_observer = nil;
static __weak NSWindow *g_osd_parent_window = nil;
static __weak NSWindow *g_osd_overlay_window = nil;
static BOOL g_osd_overlay_requested_visible = NO;
static id g_osd_space_observer = nil;
static id g_osd_overlay_close_observer = nil;
static id g_osd_parent_change_screen_observer = nil;
static id g_osd_parent_resize_observer = nil;
static id g_osd_parent_become_key_observer = nil;
static id g_osd_app_become_active_observer = nil;
static id g_osd_app_hide_observer = nil;
static id g_osd_app_unhide_observer = nil;
static BOOL g_parent_entering_fullscreen = NO;
static BOOL g_parent_exiting_fullscreen = NO;
static CFAbsoluteTime g_fullscreen_transition_until = 0.0;
static BOOL g_parent_had_shadow = YES;
static BOOL g_parent_shadow_captured = NO;
static BOOL g_app_icon_locked = NO;
static BOOL g_allow_app_icon_update = NO;

static void sync_osd_overlay_state(BOOL focusOverlay);
void nocta_detach_osd_overlay(void);

@implementation NSApplication (NoctaIconGuard)

- (void)nocta_setApplicationIconImage:(NSImage *)image {
    if (g_app_icon_locked && !g_allow_app_icon_update) {
        return;
    }
    [self nocta_setApplicationIconImage:image];
}

@end

static void nocta_install_app_icon_guard(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        Class cls = [NSApplication class];
        Method original = class_getInstanceMethod(cls, @selector(setApplicationIconImage:));
        Method swizzled = class_getInstanceMethod(cls, @selector(nocta_setApplicationIconImage:));
        if (original && swizzled) {
            method_exchangeImplementations(original, swizzled);
            g_app_icon_locked = YES;
        }
    });
}

static NSView *find_wkwebview_in_view(NSView *view) {
    if (!view) {
        return nil;
    }
    Class wkClass = NSClassFromString(@"WKWebView");
    if (wkClass && [view isKindOfClass:wkClass]) {
        return view;
    }
    for (NSView *subview in [view subviews]) {
        NSView *found = find_wkwebview_in_view(subview);
        if (found) {
            return found;
        }
    }
    return nil;
}

static void ensure_webview_first_responder(NSWindow *window) {
    if (!window) {
        return;
    }
    NSView *webview = find_wkwebview_in_view([window contentView]);
    if (!webview) {
        return;
    }
    NSResponder *current = [window firstResponder];
    if (current == webview) {
        return;
    }
    if ([current isKindOfClass:[NSView class]] && [(NSView *)current isDescendantOf:webview]) {
        return;
    }
    [window makeFirstResponder:webview];
}

static BOOL read_objc_cgfloat_property(id obj, NSString *selectorName, CGFloat *outValue) {
    if (!obj || !selectorName || !outValue) {
        return NO;
    }
    SEL sel = NSSelectorFromString(selectorName);
    if (!sel || ![obj respondsToSelector:sel]) {
        return NO;
    }
    Method method = class_getInstanceMethod([obj class], sel);
    if (!method || method_getNumberOfArguments(method) != 2) {
        return NO;
    }
    char retType[16] = {0};
    method_getReturnType(method, retType, sizeof(retType));
    IMP imp = method_getImplementation(method);
    if (!imp) {
        return NO;
    }

    CGFloat value = 0.0;
    if (retType[0] == 'd') {
        typedef double (*DoubleGetter)(id, SEL);
        value = (CGFloat)((DoubleGetter)imp)(obj, sel);
    } else if (retType[0] == 'f') {
        typedef float (*FloatGetter)(id, SEL);
        value = (CGFloat)((FloatGetter)imp)(obj, sel);
    } else {
        return NO;
    }

    if (!isfinite(value) || value < 4.0 || value > 48.0) {
        return NO;
    }
    *outValue = value;
    return YES;
}

static CGFloat detect_parent_corner_radius(NSWindow *parent) {
    if (parent) {
        NSView *themeFrame = [[parent contentView] superview];
        if (themeFrame) {
            CALayer *themeLayer = [themeFrame layer];
            if (themeLayer) {
                CGFloat r = themeLayer.cornerRadius;
                if (isfinite(r) && r >= 4.0 && r <= 48.0) {
                    return r;
                }
            }
            CGFloat frameRadius = 0.0;
            if (read_objc_cgfloat_property(themeFrame, @"_cornerRadius", &frameRadius)) {
                return frameRadius;
            }
        }
        CGFloat winRadius = 0.0;
        if (read_objc_cgfloat_property(parent, @"_cornerRadius", &winRadius)) {
            return winRadius;
        }
    }

    NSOperatingSystemVersion osVer = [[NSProcessInfo processInfo] operatingSystemVersion];
    if (osVer.majorVersion >= 26) {
        return 16.0;
    }
    if (osVer.majorVersion >= 11) {
        return 10.0;
    }
    return 6.0;
}

static void apply_layer_corner_mask(CALayer *layer, CGFloat radius, BOOL setBlackBg) {
    if (!layer) {
        return;
    }
    if (fabs(layer.cornerRadius - radius) > 0.01) {
        layer.cornerRadius = radius;
    }
    BOOL shouldMask = (radius > 0.0);
    if (layer.masksToBounds != shouldMask) {
        layer.masksToBounds = shouldMask;
    }
    // 使用运行时 selector + KVC 设置连续圆角曲线（@"continuous" 等价于 kCACornerCurveContinuous），
    // 避免 @available(...) 被 Apple Clang 降级为 ___isPlatformVersionAtLeast，
    // 导致 Rust release thin-LTO (-nodefaultlibs) 在 macOS arm64/x86_64 链接失败。
    if ([layer respondsToSelector:@selector(cornerCurve)] &&
        [layer respondsToSelector:@selector(setCornerCurve:)]) {
        NSString *continuousCurve = @"continuous";
        id currentCurve = [layer valueForKey:@"cornerCurve"];
        if (![currentCurve isKindOfClass:[NSString class]] ||
            ![(NSString *)currentCurve isEqualToString:continuousCurve]) {
            [layer setValue:continuousCurve forKey:@"cornerCurve"];
        }
    }
    if (setBlackBg) {
        CGColorRef blackCg = [[NSColor blackColor] CGColor];
        if (blackCg && (!layer.backgroundColor || !CGColorEqualToColor(layer.backgroundColor, blackCg))) {
            layer.backgroundColor = blackCg;
        }
    }
}

static BOOL rect_matches_bounds(CGRect candidate, CGRect bounds) {
    return fabs(candidate.origin.x - bounds.origin.x) <= 2.0 &&
           fabs(candidate.origin.y - bounds.origin.y) <= 2.0 &&
           fabs(candidate.size.width - bounds.size.width) <= 2.0 &&
           fabs(candidate.size.height - bounds.size.height) <= 2.0;
}

static void refresh_fullscreen_transition_guard(void) {
    if ((g_parent_entering_fullscreen || g_parent_exiting_fullscreen) &&
        CFAbsoluteTimeGetCurrent() > g_fullscreen_transition_until) {
        g_parent_entering_fullscreen = NO;
        g_parent_exiting_fullscreen = NO;
        g_fullscreen_transition_until = 0.0;
    }
}

static BOOL is_parent_fullscreen_active(NSWindow *parent) {
    refresh_fullscreen_transition_guard();
    BOOL styleFullScreen = parent ? (([parent styleMask] & NSWindowStyleMaskFullScreen) != 0) : NO;
    return g_parent_entering_fullscreen || (!g_parent_exiting_fullscreen && styleFullScreen);
}

static BOOL is_osd_parent_fullscreen_settled(NSWindow *parent) {
    refresh_fullscreen_transition_guard();
    if (!parent || g_parent_entering_fullscreen || g_parent_exiting_fullscreen) {
        return NO;
    }
    return (([parent styleMask] & NSWindowStyleMaskFullScreen) != 0);
}

static void apply_mpv_window_corner_mask(NSWindow *parent, NSWindow *mpv_window) {
    if (!parent || !mpv_window) {
        return;
    }

    BOOL isFullScreen = is_parent_fullscreen_active(parent);
    CGFloat radius = isFullScreen ? 0.0 : detect_parent_corner_radius(parent);

    if ([mpv_window isOpaque]) {
        [mpv_window setOpaque:NO];
    }
    NSColor *clearColor = [NSColor clearColor];
    if (![[mpv_window backgroundColor] isEqual:clearColor]) {
        [mpv_window setBackgroundColor:clearColor];
    }

    NSView *contentView = [mpv_window contentView];
    if (!contentView) {
        return;
    }
    if (![contentView wantsLayer]) {
        [contentView setWantsLayer:YES];
    }
    CALayer *contentLayer = [contentView layer];
    if (!contentLayer) {
        return;
    }

    [CATransaction begin];
    [CATransaction setDisableActions:YES];

    apply_layer_corner_mask(contentLayer, radius, YES);

    CGRect viewBounds = NSRectToCGRect([contentView bounds]);
    for (NSView *subview in [contentView subviews]) {
        CGRect subRect = NSRectToCGRect([subview frame]);
        if (rect_matches_bounds(subRect, viewBounds)) {
            if (![subview wantsLayer]) {
                [subview setWantsLayer:YES];
            }
            apply_layer_corner_mask([subview layer], radius, NO);
        }
    }

    CGRect layerBounds = contentLayer.bounds;
    for (CALayer *sublayer in [contentLayer sublayers]) {
        if (rect_matches_bounds(sublayer.frame, layerBounds)) {
            apply_layer_corner_mask(sublayer, radius, NO);
        }
    }

    [CATransaction commit];
}

static void reorder_mpv_window_below(void) {
    if (!g_parent_window || !g_mpv_window) {
        return;
    }
    [g_mpv_window setLevel:[g_parent_window level]];
    if ([g_mpv_window parentWindow] != g_parent_window) {
        [g_parent_window addChildWindow:g_mpv_window ordered:NSWindowBelow];
    }
    [g_mpv_window orderWindow:NSWindowBelow relativeTo:[g_parent_window windowNumber]];
}

static void sync_window_shadows(void) {
    if (!g_parent_window || !g_mpv_window) {
        return;
    }

    // 透明 WebView 父窗体压在 mpv 视频窗体之上时，若保留父窗体原生阴影，
    // WindowServer 会沿透明渐变层边缘向下方视频投射 1px 深色阴影边框线。
    // 因此嵌入期间关闭父窗体阴影，并将桌面投影交给底层的 mpv 窗体承担。
    if ([g_parent_window hasShadow]) {
        [g_parent_window setHasShadow:NO];
        [g_parent_window invalidateShadow];
    }

    BOOL parentFullScreen = is_parent_fullscreen_active(g_parent_window);
    BOOL desiredMpvShadow = (!parentFullScreen && g_parent_had_shadow);
    if ([g_mpv_window hasShadow] != desiredMpvShadow) {
        [g_mpv_window setHasShadow:desiredMpvShadow];
        [g_mpv_window invalidateShadow];
    }
}

static void sync_mpv_window(void) {
    if (g_parent_window && g_mpv_window) {
        NSRect targetFrame = [g_parent_window frame];
        if (!NSEqualRects([g_mpv_window frame], targetFrame)) {
            [g_mpv_window setFrame:targetFrame display:YES];
        }
        apply_mpv_window_corner_mask(g_parent_window, g_mpv_window);
        sync_window_shadows();
        reorder_mpv_window_below();
    }
    if (g_osd_overlay_window) {
        sync_osd_overlay_state(NO);
    }
}

static NSWindow *find_mpv_window(NSWindow *parent, NSString *title) {
    for (NSWindow *window in [NSApp windows]) {
        if (window == parent) {
            continue;
        }
        if ([[window title] isEqualToString:title]) {
            return window;
        }
    }
    return nil;
}

static void stop_observing_parent_window(void) {
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    if (g_change_screen_observer) {
        [center removeObserver:g_change_screen_observer];
        g_change_screen_observer = nil;
    }
    if (g_resize_observer) {
        [center removeObserver:g_resize_observer];
        g_resize_observer = nil;
    }
    if (g_move_observer) {
        [center removeObserver:g_move_observer];
        g_move_observer = nil;
    }
}

static void observe_parent_window(NSWindow *parent) {
    stop_observing_parent_window();

    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    NSOperationQueue *queue = [NSOperationQueue mainQueue];

    g_change_screen_observer =
        [center addObserverForName:NSWindowDidChangeScreenNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_mpv_window();
    }];
    g_resize_observer =
        [center addObserverForName:NSWindowDidResizeNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_mpv_window();
    }];
    g_move_observer =
        [center addObserverForName:NSWindowDidMoveNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_mpv_window();
    }];
}

int nocta_attach_mpv_window(void *parent_ptr, const char *title_ptr) {
    nocta_install_app_icon_guard();
    if (!parent_ptr || !title_ptr) {
        return 0;
    }

    NSWindow *parent = (__bridge NSWindow *)parent_ptr;
    NSString *title = [NSString stringWithUTF8String:title_ptr];
    if (!title) {
        return 0;
    }

    NSWindow *mpv_window = find_mpv_window(parent, title);
    if (!mpv_window) {
        return 0;
    }

    if (g_parent_window && g_parent_window != parent && g_parent_shadow_captured) {
        [g_parent_window setHasShadow:g_parent_had_shadow];
        [g_parent_window invalidateShadow];
        g_parent_shadow_captured = NO;
    }
    if (!g_parent_shadow_captured) {
        g_parent_had_shadow = [parent hasShadow];
        g_parent_shadow_captured = YES;
    }

    if (mpv_window != g_mpv_window) {
        if (g_mpv_window) {
            [g_parent_window removeChildWindow:g_mpv_window];
            [g_mpv_window orderOut:nil];
        }

        g_parent_window = parent;
        g_mpv_window = mpv_window;

        [mpv_window setStyleMask:NSWindowStyleMaskBorderless];
        [mpv_window setTitlebarAppearsTransparent:YES];
        [mpv_window setTitleVisibility:NSWindowTitleHidden];
        [mpv_window setMovable:NO];
        [mpv_window setIgnoresMouseEvents:YES];
        [mpv_window setReleasedWhenClosed:NO];
        [mpv_window setHidesOnDeactivate:NO];
        [mpv_window setOpaque:NO];
        [mpv_window setBackgroundColor:[NSColor clearColor]];
        [mpv_window setLevel:[parent level]];
        [mpv_window setCollectionBehavior:(NSWindowCollectionBehaviorFullScreenAuxiliary |
                                           NSWindowCollectionBehaviorIgnoresCycle)];
    }

    g_parent_window = parent;
    g_mpv_window = mpv_window;
    refresh_fullscreen_transition_guard();
    observe_parent_window(parent);
    sync_mpv_window();

    reorder_mpv_window_below();
    [parent makeKeyAndOrderFront:nil];
    ensure_webview_first_responder(parent);

    if (!g_sync_timer) {
        g_sync_timer = [NSTimer scheduledTimerWithTimeInterval:0.2
                                                       repeats:YES
                                                         block:^(__unused NSTimer *timer) {
            sync_mpv_window();
        }];
    }

    return 1;
}

void nocta_detach_mpv_window(void) {
    [g_sync_timer invalidate];
    g_sync_timer = nil;
    stop_observing_parent_window();
    if (!g_osd_overlay_window) {
        refresh_fullscreen_transition_guard();
    }

    if (g_mpv_window) {
        [g_mpv_window setHasShadow:NO];
        if (g_parent_window) {
            [g_parent_window removeChildWindow:g_mpv_window];
        }
        [g_mpv_window orderOut:nil];
    }

    if (g_parent_window && g_parent_shadow_captured) {
        [g_parent_window setHasShadow:g_parent_had_shadow];
        [g_parent_window invalidateShadow];
    }
    g_parent_shadow_captured = NO;

    g_parent_window = nil;
    g_mpv_window = nil;
}

static NSWindowLevel desired_osd_overlay_level(NSWindow *parent) {
    NSWindowLevel parentLevel = parent ? [parent level] : NSNormalWindowLevel;
    NSWindowLevel mpvLevel = g_mpv_window ? [g_mpv_window level] : parentLevel;
    NSWindowLevel baseLevel = (mpvLevel > parentLevel) ? mpvLevel : parentLevel;
    NSWindowLevel level = (baseLevel < NSFloatingWindowLevel)
        ? NSFloatingWindowLevel
        : (baseLevel + 1);
    if (level >= NSMainMenuWindowLevel) {
        level = NSMainMenuWindowLevel - 1;
    }
    return level;
}

static void apply_osd_overlay_window_attributes(NSWindow *window) {
    if (!window) {
        return;
    }

    // 显式指定 NSWindowCollectionBehaviorManaged（取代非 Normal level 默认的 Transient「跨空间漂浮」），
    // 并配合 FullScreenAuxiliary + IgnoresCycle，确保浮层仅随全屏父窗口留在所属全屏 Space 内。
    NSWindowCollectionBehavior desiredBehavior =
        (NSWindowCollectionBehaviorFullScreenAuxiliary |
         NSWindowCollectionBehaviorIgnoresCycle |
         NSWindowCollectionBehaviorManaged);
    if ([window collectionBehavior] != desiredBehavior) {
        [window setCollectionBehavior:desiredBehavior];
    }
    if ([window hidesOnDeactivate]) {
        [window setHidesOnDeactivate:NO];
    }
    if (![window canHide]) {
        [window setCanHide:YES];
    }
    if ([window isOpaque]) {
        [window setOpaque:NO];
    }
    NSColor *clearColor = [NSColor clearColor];
    if (![[window backgroundColor] isEqual:clearColor]) {
        [window setBackgroundColor:clearColor];
    }
    if ([window hasShadow]) {
        [window setHasShadow:NO];
    }
    if ([window isMovable]) {
        [window setMovable:NO];
    }
    if ([window isReleasedWhenClosed]) {
        [window setReleasedWhenClosed:NO];
    }
}

static void hide_osd_overlay_window(NSWindow *overlay) {
    if (!overlay) {
        return;
    }
    NSWindow *currentParent = [overlay parentWindow];
    if (currentParent) {
        [currentParent removeChildWindow:overlay];
    }
    if ([overlay isVisible]) {
        [overlay orderOut:nil];
    }
}

static BOOL should_show_osd_overlay(NSWindow *parent, NSWindow *overlay) {
    if (!overlay || !parent) {
        return NO;
    }
    if (!g_osd_overlay_requested_visible) {
        return NO;
    }
    if ([NSApp isHidden]) {
        return NO;
    }
    if (!is_osd_parent_fullscreen_settled(parent)) {
        return NO;
    }
    if (![parent isVisible] || [parent isMiniaturized]) {
        return NO;
    }
    if (![parent isOnActiveSpace]) {
        return NO;
    }
    return YES;
}

static void sync_osd_overlay_state(BOOL focusOverlay) {
    NSWindow *overlay = g_osd_overlay_window;
    NSWindow *parent = g_osd_parent_window;
    if (!overlay || !parent) {
        return;
    }

    apply_osd_overlay_window_attributes(overlay);

    if (!should_show_osd_overlay(parent, overlay)) {
        hide_osd_overlay_window(overlay);
        return;
    }

    NSRect targetFrame = [parent frame];
    if (!NSEqualRects([overlay frame], targetFrame)) {
        [overlay setFrame:targetFrame display:[overlay isVisible]];
    }

    BOOL needsAttach = ([overlay parentWindow] != parent);
    BOOL wasHidden = ![overlay isVisible];
    if (needsAttach) {
        NSWindow *oldParent = [overlay parentWindow];
        if (oldParent) {
            [oldParent removeChildWindow:overlay];
        }
        [parent addChildWindow:overlay ordered:NSWindowAbove];
    }

    NSWindowLevel desiredLevel = desired_osd_overlay_level(parent);
    BOOL levelChanged = ([overlay level] != desiredLevel);
    if (levelChanged) {
        [overlay setLevel:desiredLevel];
    }

    // addChildWindow / setLevel 后再次确保 collectionBehavior 未被 AppKit 重置
    apply_osd_overlay_window_attributes(overlay);

    BOOL appActive = [NSApp isActive];
    if (needsAttach || wasHidden || levelChanged || (focusOverlay && appActive)) {
        NSInteger anchorNumber = 0;
        if (g_mpv_window && [g_mpv_window isVisible] && [overlay level] == [g_mpv_window level]) {
            anchorNumber = [g_mpv_window windowNumber];
        } else if ([overlay level] == [parent level]) {
            anchorNumber = [parent windowNumber];
        }
        [overlay orderWindow:NSWindowAbove relativeTo:anchorNumber];
    }

    if (focusOverlay && appActive) {
        if (![overlay isKeyWindow]) {
            [overlay makeKeyAndOrderFront:nil];
            if ([overlay level] != desiredLevel) {
                [overlay setLevel:desiredLevel];
            }
            apply_osd_overlay_window_attributes(overlay);
        }
        ensure_webview_first_responder(overlay);
    }
}

static void stop_observing_osd_overlay(void) {
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    NSNotificationCenter *wsCenter = [[NSWorkspace sharedWorkspace] notificationCenter];

    if (g_osd_space_observer) {
        [wsCenter removeObserver:g_osd_space_observer];
        g_osd_space_observer = nil;
    }
    if (g_osd_overlay_close_observer) {
        [center removeObserver:g_osd_overlay_close_observer];
        g_osd_overlay_close_observer = nil;
    }
    if (g_osd_parent_change_screen_observer) {
        [center removeObserver:g_osd_parent_change_screen_observer];
        g_osd_parent_change_screen_observer = nil;
    }
    if (g_osd_parent_resize_observer) {
        [center removeObserver:g_osd_parent_resize_observer];
        g_osd_parent_resize_observer = nil;
    }
    if (g_osd_parent_become_key_observer) {
        [center removeObserver:g_osd_parent_become_key_observer];
        g_osd_parent_become_key_observer = nil;
    }
    if (g_osd_app_become_active_observer) {
        [center removeObserver:g_osd_app_become_active_observer];
        g_osd_app_become_active_observer = nil;
    }
    if (g_osd_app_hide_observer) {
        [center removeObserver:g_osd_app_hide_observer];
        g_osd_app_hide_observer = nil;
    }
    if (g_osd_app_unhide_observer) {
        [center removeObserver:g_osd_app_unhide_observer];
        g_osd_app_unhide_observer = nil;
    }
}

static void observe_osd_overlay(NSWindow *parent, NSWindow *overlay) {
    stop_observing_osd_overlay();

    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    NSNotificationCenter *wsCenter = [[NSWorkspace sharedWorkspace] notificationCenter];
    NSOperationQueue *queue = [NSOperationQueue mainQueue];

    g_osd_space_observer =
        [wsCenter addObserverForName:NSWorkspaceActiveSpaceDidChangeNotification
                              object:nil
                               queue:queue
                          usingBlock:^(__unused NSNotification *note) {
        sync_osd_overlay_state(YES);
        dispatch_async(dispatch_get_main_queue(), ^{
            sync_osd_overlay_state(YES);
        });
    }];

    __weak NSWindow *weakOverlay = overlay;
    g_osd_overlay_close_observer =
        [center addObserverForName:NSWindowWillCloseNotification
                            object:overlay
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        NSWindow *closingOverlay = weakOverlay;
        if (!closingOverlay || closingOverlay == g_osd_overlay_window) {
            nocta_detach_osd_overlay();
        }
    }];

    g_osd_parent_change_screen_observer =
        [center addObserverForName:NSWindowDidChangeScreenNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_osd_overlay_state(NO);
    }];
    g_osd_parent_resize_observer =
        [center addObserverForName:NSWindowDidResizeNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_osd_overlay_state(NO);
    }];
    g_osd_parent_become_key_observer =
        [center addObserverForName:NSWindowDidBecomeKeyNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSWindow *strongParent = g_osd_parent_window;
            NSWindow *strongOverlay = g_osd_overlay_window;
            if (should_show_osd_overlay(strongParent, strongOverlay) && [NSApp isActive]) {
                sync_osd_overlay_state(YES);
            }
        });
    }];
    g_osd_app_become_active_observer =
        [center addObserverForName:NSApplicationDidBecomeActiveNotification
                            object:NSApp
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSWindow *strongParent = g_osd_parent_window;
            NSWindow *strongOverlay = g_osd_overlay_window;
            if (should_show_osd_overlay(strongParent, strongOverlay)) {
                sync_osd_overlay_state(YES);
            }
        });
    }];
    g_osd_app_hide_observer =
        [center addObserverForName:NSApplicationDidHideNotification
                            object:NSApp
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        hide_osd_overlay_window(g_osd_overlay_window);
    }];
    g_osd_app_unhide_observer =
        [center addObserverForName:NSApplicationDidUnhideNotification
                            object:NSApp
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_osd_overlay_state(NO);
    }];
}

// 全屏 OSD 浮层：绑定至全屏主窗口（addChildWindow）并按 Active Space 状态联动显隐，
// 防止切换桌面（Ctrl+左/右、调度中心等）时浮层泄漏到普通桌面空间。
void nocta_configure_osd_overlay(void *parent_ptr, void *overlay_ptr) {
    if (!parent_ptr || !overlay_ptr) {
        return;
    }

    NSWindow *parent = (__bridge NSWindow *)parent_ptr;
    NSWindow *overlay = (__bridge NSWindow *)overlay_ptr;

    NSWindow *prevOverlay = g_osd_overlay_window;
    if (prevOverlay && prevOverlay != overlay) {
        hide_osd_overlay_window(prevOverlay);
    }

    g_osd_parent_window = parent;
    g_osd_overlay_window = overlay;
    g_osd_overlay_requested_visible = NO;

    apply_osd_overlay_window_attributes(overlay);
    observe_osd_overlay(parent, overlay);
    // 初始化阶段保持隐藏，等待前端首帧状态同步后由 nocta_show_osd_overlay 决定是否展示
    hide_osd_overlay_window(overlay);
}

void nocta_show_osd_overlay(void *parent_ptr, void *overlay_ptr) {
    if (!parent_ptr || !overlay_ptr) {
        return;
    }

    NSWindow *parent = (__bridge NSWindow *)parent_ptr;
    NSWindow *overlay = (__bridge NSWindow *)overlay_ptr;

    NSWindow *prevOverlay = g_osd_overlay_window;
    if (prevOverlay != overlay || g_osd_parent_window != parent) {
        if (prevOverlay && prevOverlay != overlay) {
            hide_osd_overlay_window(prevOverlay);
        }
        g_osd_parent_window = parent;
        g_osd_overlay_window = overlay;
        observe_osd_overlay(parent, overlay);
    }

    g_osd_overlay_requested_visible = YES;
    sync_osd_overlay_state(YES);
}

void nocta_detach_osd_overlay(void) {
    stop_observing_osd_overlay();
    g_osd_overlay_requested_visible = NO;
    hide_osd_overlay_window(g_osd_overlay_window);
    g_osd_overlay_window = nil;
    g_osd_parent_window = nil;
}

void nocta_focus_webview(void *window_ptr) {
    if (!window_ptr) {
        return;
    }
    NSWindow *window = (__bridge NSWindow *)window_ptr;
    // 仅在应用激活且窗口位于当前活动 Space 时恢复焦点，防止切桌面后被强行拉回原 Space
    if ([NSApp isActive] && [window isVisible] && ![window isMiniaturized] && [window isOnActiveSpace]) {
        [window makeKeyAndOrderFront:nil];
        ensure_webview_first_responder(window);
    }
}

// 修复 macOS 无边框主窗口在进入/退出全屏后 tao::set_style_mask 将 firstResponder 重置为 TaoView
// 导致 WKWebView 丢失键盘快捷键（如 F / Cmd+F）响应的问题，并确保支持原生全屏。
void nocta_configure_main_window(void *window_ptr) {
    if (!window_ptr) {
        return;
    }

    NSWindow *window = (__bridge NSWindow *)window_ptr;
    NSWindowCollectionBehavior behavior = [window collectionBehavior];
    if ((behavior & NSWindowCollectionBehaviorFullScreenPrimary) == 0) {
        [window setCollectionBehavior:(behavior | NSWindowCollectionBehaviorFullScreenPrimary)];
    }

    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    NSOperationQueue *queue = [NSOperationQueue mainQueue];

    if (g_main_will_enter_fs_observer) {
        [center removeObserver:g_main_will_enter_fs_observer];
        g_main_will_enter_fs_observer = nil;
    }
    if (g_main_enter_fs_observer) {
        [center removeObserver:g_main_enter_fs_observer];
        g_main_enter_fs_observer = nil;
    }
    if (g_main_will_exit_fs_observer) {
        [center removeObserver:g_main_will_exit_fs_observer];
        g_main_will_exit_fs_observer = nil;
    }
    if (g_main_exit_fs_observer) {
        [center removeObserver:g_main_exit_fs_observer];
        g_main_exit_fs_observer = nil;
    }
    if (g_main_become_key_observer) {
        [center removeObserver:g_main_become_key_observer];
        g_main_become_key_observer = nil;
    }

    __weak NSWindow *weakWindow = window;
    void (^restoreFocusBlock)(NSNotification *) = ^(__unused NSNotification *note) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSWindow *strongWindow = weakWindow;
            if (strongWindow && [strongWindow isKeyWindow]) {
                ensure_webview_first_responder(strongWindow);
            }
        });
    };

    g_main_will_enter_fs_observer =
        [center addObserverForName:NSWindowWillEnterFullScreenNotification
                            object:window
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        g_parent_entering_fullscreen = YES;
        g_parent_exiting_fullscreen = NO;
        g_fullscreen_transition_until = CFAbsoluteTimeGetCurrent() + 2.0;
        sync_mpv_window();
    }];
    g_main_enter_fs_observer =
        [center addObserverForName:NSWindowDidEnterFullScreenNotification
                            object:window
                             queue:queue
                        usingBlock:^(NSNotification *note) {
        g_parent_entering_fullscreen = NO;
        g_parent_exiting_fullscreen = NO;
        g_fullscreen_transition_until = 0.0;
        sync_mpv_window();
        sync_osd_overlay_state(YES);
        dispatch_async(dispatch_get_main_queue(), ^{
            sync_osd_overlay_state(YES);
        });
        restoreFocusBlock(note);
    }];
    g_main_will_exit_fs_observer =
        [center addObserverForName:NSWindowWillExitFullScreenNotification
                            object:window
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        g_parent_exiting_fullscreen = YES;
        g_parent_entering_fullscreen = NO;
        g_fullscreen_transition_until = CFAbsoluteTimeGetCurrent() + 2.0;
        sync_mpv_window();
    }];
    g_main_exit_fs_observer =
        [center addObserverForName:NSWindowDidExitFullScreenNotification
                            object:window
                             queue:queue
                        usingBlock:^(NSNotification *note) {
        g_parent_exiting_fullscreen = NO;
        g_parent_entering_fullscreen = NO;
        g_fullscreen_transition_until = 0.0;
        sync_mpv_window();
        restoreFocusBlock(note);
    }];
    g_main_become_key_observer =
        [center addObserverForName:NSWindowDidBecomeKeyNotification
                            object:window
                             queue:queue
                        usingBlock:restoreFocusBlock];

    restoreFocusBlock(nil);
}

// 拦截 libmpv (Common.setAppIcon) 在非 swift.Application 进程中强行覆盖 [NSApp setApplicationIconImage:] 的行为：
// 在 .app 包中保持原生 bundle icon.icns（nil），在 dev 无包运行态下则注入并锁定 Nocta 应用图标。
void nocta_protect_app_icon(const void *fallback_icon_bytes, size_t fallback_icon_len) {
    nocta_install_app_icon_guard();
    if (!NSApp) {
        return;
    }

    NSString *bundlePath = [[NSBundle mainBundle] bundlePath];
    BOOL isAppBundle = bundlePath && [bundlePath hasSuffix:@".app"];

    if (isAppBundle) {
        g_allow_app_icon_update = YES;
        [NSApp setApplicationIconImage:nil];
        g_allow_app_icon_update = NO;
    } else if (fallback_icon_bytes && fallback_icon_len > 0) {
        NSData *iconData = [NSData dataWithBytes:fallback_icon_bytes length:fallback_icon_len];
        NSImage *iconImage = [[NSImage alloc] initWithData:iconData];
        if (iconImage) {
            g_allow_app_icon_update = YES;
            [NSApp setApplicationIconImage:iconImage];
            g_allow_app_icon_update = NO;
        }
    }
}
