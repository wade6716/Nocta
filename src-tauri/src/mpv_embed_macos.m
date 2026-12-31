#import <Cocoa/Cocoa.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>
#include <math.h>
#include <stdatomic.h>
#include <stddef.h>

typedef void (*NoctaFullscreenCallback)(int is_fullscreen);
typedef void (*NoctaMouseMoveCallback)(double x, double y);

static NSWindow *g_parent_window = nil;
static NSWindow *g_mpv_window = nil;
static NSWindow *g_notch_backdrop_window = nil;
static __weak NSWindow *g_configured_main_window = nil;
static NSTimer *g_sync_timer = nil;
static id g_change_screen_observer = nil;
static id g_resize_observer = nil;
static id g_move_observer = nil;
static id g_main_become_key_observer = nil;
static id g_app_become_active_observer = nil;
static id g_app_resign_active_observer = nil;
static id g_screen_params_observer = nil;
static id g_local_mouse_move_monitor = nil;
static id g_global_mouse_move_monitor = nil;
static NoctaMouseMoveCallback g_mouse_move_callback = NULL;
static BOOL g_has_last_mouse_pos = NO;
static double g_last_mouse_x = 0.0;
static double g_last_mouse_y = 0.0;
static CFTimeInterval g_last_mouse_emit_at = 0.0;
static BOOL g_last_sync_fullscreen = NO;
static NSInteger g_last_notch_anchor_window_number = 0;
static __weak NSWindow *g_last_masked_mpv_window = nil;
static BOOL g_last_masked_fullscreen = NO;
static CGFloat g_last_masked_radius = -1.0;
static NSUInteger g_last_masked_subview_count = NSUIntegerMax;
static NSUInteger g_last_masked_sublayer_count = NSUIntegerMax;
static NSSize g_last_masked_size = {0.0, 0.0};

// 传统无边框全屏（Legacy Borderless Fullscreen）状态与进入前窗口快照
static BOOL g_legacy_fullscreen_active = NO;
static atomic_int g_legacy_fullscreen_atomic = 0;
static BOOL g_legacy_fs_transitioning = NO;
static NSRect g_legacy_fs_saved_frame = {{0, 0}, {1280, 800}};
static NSWindowStyleMask g_legacy_fs_saved_style_mask = 0;
static NSSize g_legacy_fs_saved_min_size = {960, 600};
static NSSize g_legacy_fs_saved_max_size = {FLT_MAX, FLT_MAX};
static BOOL g_legacy_fs_saved_movable = YES;
static BOOL g_legacy_fs_saved_titlebar_transparent = YES;
static NSWindowTitleVisibility g_legacy_fs_saved_title_visibility = NSWindowTitleHidden;
static BOOL g_legacy_fs_saved_has_shadow = YES;
static NSWindowLevel g_legacy_fs_saved_level = 0;
static BOOL g_legacy_fs_level_captured = NO;
static NoctaFullscreenCallback g_fullscreen_callback = NULL;

static BOOL g_parent_had_shadow = YES;
static BOOL g_parent_shadow_captured = NO;
static BOOL g_app_icon_locked = NO;
static BOOL g_allow_app_icon_update = NO;

int nocta_set_legacy_fullscreen(void *window_ptr, int fullscreen);
static void sync_mpv_window(BOOL forceReorder);
static void sync_notch_backdrop_window(NSWindow *parent, BOOL forceReorder);

static void reset_mpv_corner_mask_cache(void) {
    g_last_masked_mpv_window = nil;
    g_last_masked_fullscreen = NO;
    g_last_masked_radius = -1.0;
    g_last_masked_subview_count = NSUIntegerMax;
    g_last_masked_sublayer_count = NSUIntegerMax;
    g_last_masked_size = NSMakeSize(0.0, 0.0);
}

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

// 仅在子类（TaoWindow）上挂载/替换实例方法，绝不污染全局基类 NSWindow 的方法表
static IMP install_subclass_method_hook(Class cls, SEL sel, IMP newImp) {
    if (!cls || !sel || !newImp) {
        return NULL;
    }
    Method m = class_getInstanceMethod(cls, sel);
    if (!m) {
        return NULL;
    }
    IMP origImp = method_getImplementation(m);
    const char *types = method_getTypeEncoding(m);
    if (!class_addMethod(cls, sel, newImp, types)) {
        origImp = method_setImplementation(m, newImp);
    }
    return origImp;
}

static IMP g_original_toggle_fullscreen_imp = NULL;
static IMP g_original_validate_ui_item_imp = NULL;
static IMP g_original_validate_menu_item_imp = NULL;

static void nocta_swizzled_toggleFullScreen(id self, SEL _cmd, id sender) {
    NSWindow *mainWin = g_configured_main_window;
    if (mainWin && self == mainWin) {
        int nextState = g_legacy_fullscreen_active ? 0 : 1;
        nocta_set_legacy_fullscreen((__bridge void *)mainWin, nextState);
        return;
    }
    if (g_original_toggle_fullscreen_imp) {
        typedef void (*ToggleFsFn)(id, SEL, id);
        ((ToggleFsFn)g_original_toggle_fullscreen_imp)(self, _cmd, sender);
    }
}

static BOOL nocta_swizzled_validateUserInterfaceItem(
    id self,
    SEL _cmd,
    id<NSValidatedUserInterfaceItem> item
) {
    NSWindow *mainWin = g_configured_main_window;
    if (mainWin && self == mainWin && item && [item action] == @selector(toggleFullScreen:)) {
        // 即使主窗口处于 NSWindowStyleMaskBorderless 全屏态，也保持 Ctrl+Cmd+F / Fn+F / 菜单项可用以支持随时退全屏
        return YES;
    }
    if (g_original_validate_ui_item_imp) {
        typedef BOOL (*ValidateUiFn)(id, SEL, id<NSValidatedUserInterfaceItem>);
        return ((ValidateUiFn)g_original_validate_ui_item_imp)(self, _cmd, item);
    }
    return YES;
}

static BOOL nocta_swizzled_validateMenuItem(id self, SEL _cmd, NSMenuItem *menuItem) {
    NSWindow *mainWin = g_configured_main_window;
    if (mainWin && self == mainWin && menuItem && [menuItem action] == @selector(toggleFullScreen:)) {
        return YES;
    }
    if (g_original_validate_menu_item_imp) {
        typedef BOOL (*ValidateMenuFn)(id, SEL, NSMenuItem *);
        return ((ValidateMenuFn)g_original_validate_menu_item_imp)(self, _cmd, menuItem);
    }
    return YES;
}

static void nocta_install_main_window_fullscreen_hook(NSWindow *window) {
    if (!window) {
        return;
    }
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        Class winCls = [window class];
        g_original_toggle_fullscreen_imp = install_subclass_method_hook(
            winCls,
            @selector(toggleFullScreen:),
            (IMP)nocta_swizzled_toggleFullScreen
        );
        g_original_validate_ui_item_imp = install_subclass_method_hook(
            winCls,
            @selector(validateUserInterfaceItem:),
            (IMP)nocta_swizzled_validateUserInterfaceItem
        );
        g_original_validate_menu_item_imp = install_subclass_method_hook(
            winCls,
            @selector(validateMenuItem:),
            (IMP)nocta_swizzled_validateMenuItem
        );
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

// 运行时检测 macOS 12+ NSScreen.safeAreaInsets.top（避免使用 @available 触发 ___isPlatformVersionAtLeast 链接错误）
static CGFloat detect_screen_top_safe_inset(NSScreen *screen) {
    if (!screen) {
        return 0.0;
    }
    SEL sel = NSSelectorFromString(@"safeAreaInsets");
    if (!sel || ![screen respondsToSelector:sel]) {
        return 0.0;
    }
    NSMethodSignature *sig = [screen methodSignatureForSelector:sel];
    if (!sig || [sig methodReturnLength] != sizeof(NSEdgeInsets)) {
        return 0.0;
    }
    NSInvocation *inv = [NSInvocation invocationWithMethodSignature:sig];
    [inv setTarget:screen];
    [inv setSelector:sel];
    [inv invoke];
    NSEdgeInsets insets = {0.0, 0.0, 0.0, 0.0};
    [inv getReturnValue:&insets];
    if (!isfinite(insets.top) || insets.top <= 0.0 || insets.top > 120.0) {
        return 0.0;
    }
    return insets.top;
}

static NSScreen *resolve_target_screen(NSWindow *window) {
    NSScreen *screen = (window ? [window screen] : nil) ?: [NSScreen mainScreen];
    if (!screen) {
        NSArray<NSScreen *> *screens = [NSScreen screens];
        if ([screens count] > 0) {
            screen = [screens firstObject];
        }
    }
    return screen;
}

static NSRect target_legacy_fullscreen_frame(NSWindow *window) {
    NSScreen *screen = resolve_target_screen(window);
    if (!screen) {
        return window ? [window frame] : NSMakeRect(0, 0, 1280, 800);
    }
    NSRect frame = [screen frame];
    CGFloat topInset = detect_screen_top_safe_inset(screen);
    if (topInset > 0.0 && frame.size.height > topInset + 240.0) {
        frame.size.height -= topInset;
    }
    return frame;
}

// 校验退出全屏时保存的窗口坐标是否仍在当前已连接显示器可见区域内（防全屏期间拔掉大屏/外接显示器导致窗口或顶栏交通灯被裁切到屏幕外）
static NSRect sanitize_restored_window_frame(NSRect savedFrame, NSWindow *window) {
    NSArray<NSScreen *> *screens = [NSScreen screens];
    NSScreen *bestScreen = nil;
    CGFloat bestArea = 0.0;

    for (NSScreen *scr in screens) {
        NSRect vis = [scr visibleFrame];
        NSRect inter = NSIntersectionRect(savedFrame, vis);
        if (!NSIsEmptyRect(inter) && inter.size.width >= 80.0 && inter.size.height >= 80.0) {
            CGFloat area = inter.size.width * inter.size.height;
            if (area > bestArea) {
                bestArea = area;
                bestScreen = scr;
            }
        }
    }

    if (bestScreen) {
        NSRect vis = [bestScreen visibleFrame];
        const CGFloat minTitleBarVisibleH = 36.0;
        const CGFloat minTitleBarVisibleW = 120.0;
        NSRect clamped = savedFrame;

        if (clamped.size.width > vis.size.width) {
            clamped.size.width = vis.size.width;
        }
        if (clamped.size.height > vis.size.height) {
            clamped.size.height = vis.size.height;
        }

        // 确保窗口顶部（NSMaxY）处于可见工作区内，防止标题栏与交通灯被裁切到菜单栏/刘海上方或屏底之下
        if (NSMaxY(clamped) > NSMaxY(vis)) {
            clamped.origin.y = NSMaxY(vis) - clamped.size.height;
        }
        if (NSMaxY(clamped) < NSMinY(vis) + minTitleBarVisibleH) {
            clamped.origin.y = NSMinY(vis) + minTitleBarVisibleH - clamped.size.height;
        }

        // 确保左上角交通灯与足够的顶栏拖拽区域位于可见工作区内
        if (NSMinX(clamped) < NSMinX(vis)) {
            clamped.origin.x = NSMinX(vis);
        }
        if (NSMinX(clamped) + minTitleBarVisibleW > NSMaxX(vis)) {
            clamped.origin.x = fmax(NSMinX(vis), NSMaxX(vis) - clamped.size.width);
        }

        return clamped;
    }

    NSScreen *fallback = resolve_target_screen(window);
    if (!fallback) {
        return savedFrame;
    }
    NSRect vis = [fallback visibleFrame];
    CGFloat margin = 24.0;
    CGFloat maxW = vis.size.width > margin * 2.0 ? (vis.size.width - margin * 2.0) : vis.size.width;
    CGFloat maxH = vis.size.height > margin * 2.0 ? (vis.size.height - margin * 2.0) : vis.size.height;
    CGFloat targetW = fmin(fmax(savedFrame.size.width, 640.0), fmax(maxW, 320.0));
    CGFloat targetH = fmin(fmax(savedFrame.size.height, 420.0), fmax(maxH, 240.0));
    CGFloat posX = vis.origin.x + round((vis.size.width - targetW) * 0.5);
    CGFloat posY = vis.origin.y + round((vis.size.height - targetH) * 0.5);
    return NSMakeRect(posX, posY, targetW, targetH);
}

// 为带物理刘海（safeAreaInsets.top > 0）的 MacBook 顶部耳朵条铺设纯黑护底子窗口，
// 避免普通桌面 Space 自动隐藏菜单栏后在刘海两侧透出亮色桌面壁纸或后台窗口顶边。
static NSWindow *ensure_notch_backdrop_window(void) {
    if (!g_notch_backdrop_window) {
        NSWindow *win = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 100, 32)
                                                    styleMask:NSWindowStyleMaskBorderless
                                                      backing:NSBackingStoreBuffered
                                                        defer:NO];
        [win setOpaque:YES];
        [win setBackgroundColor:[NSColor blackColor]];
        [win setIgnoresMouseEvents:YES];
        [win setHasShadow:NO];
        [win setMovable:NO];
        [win setReleasedWhenClosed:NO];
        [win setHidesOnDeactivate:NO];
        [win setCollectionBehavior:(NSWindowCollectionBehaviorFullScreenAuxiliary |
                                    NSWindowCollectionBehaviorIgnoresCycle)];
        g_notch_backdrop_window = win;
    }
    return g_notch_backdrop_window;
}

static void hide_notch_backdrop_window(void) {
    g_last_notch_anchor_window_number = 0;
    if (!g_notch_backdrop_window) {
        return;
    }
    NSWindow *parent = [g_notch_backdrop_window parentWindow];
    if (parent) {
        [parent removeChildWindow:g_notch_backdrop_window];
    }
    if ([g_notch_backdrop_window isVisible]) {
        [g_notch_backdrop_window orderOut:nil];
    }
}

static void sync_notch_backdrop_window(NSWindow *parent, BOOL forceReorder) {
    if (!parent || !g_legacy_fullscreen_active || parent != g_configured_main_window) {
        hide_notch_backdrop_window();
        return;
    }
    NSScreen *screen = resolve_target_screen(parent);
    CGFloat topInset = detect_screen_top_safe_inset(screen);
    if (!screen || topInset <= 0.0) {
        hide_notch_backdrop_window();
        return;
    }

    NSWindow *backdrop = ensure_notch_backdrop_window();
    NSRect screenFrame = [screen frame];
    // 向下重叠 1pt 消除分倍率缩放下的亚像素接缝
    NSRect stripFrame = NSMakeRect(
        screenFrame.origin.x,
        screenFrame.origin.y + screenFrame.size.height - topInset - 1.0,
        screenFrame.size.width,
        topInset + 1.0
    );

    BOOL levelChanged = ([backdrop level] != [parent level]);
    if (levelChanged) {
        [backdrop setLevel:[parent level]];
    }
    BOOL frameChanged = !NSEqualRects([backdrop frame], stripFrame);
    if (frameChanged) {
        [backdrop setFrame:stripFrame display:YES];
    }
    BOOL parentChanged = ([backdrop parentWindow] != parent);
    if (parentChanged) {
        NSWindow *oldParent = [backdrop parentWindow];
        if (oldParent) {
            [oldParent removeChildWindow:backdrop];
        }
        [parent addChildWindow:backdrop ordered:NSWindowBelow];
    }
    NSInteger anchorNumber = (g_mpv_window && [g_mpv_window isVisible])
        ? [g_mpv_window windowNumber]
        : [parent windowNumber];
    BOOL wasHidden = ![backdrop isVisible];
    BOOL anchorChanged = (g_last_notch_anchor_window_number != anchorNumber);
    // 仅在首次显示、窗口几何/层级/锚点变化或显式强制重排时调用 orderWindow:relativeTo:，
    // 严禁在定时巡检中高频触发全局 WindowServer Z 序事务拖慢外接显示器交互。
    if (forceReorder || parentChanged || frameChanged || levelChanged || wasHidden || anchorChanged) {
        [backdrop orderWindow:NSWindowBelow relativeTo:anchorNumber];
        g_last_notch_anchor_window_number = anchorNumber;
    }
}

// 恢复 Tauri Overlay 标题栏交通灯位置（与 wry::inset_traffic_lights { x: 16, y: 18 } 算法 100% 幂等对齐）
static void restore_overlay_traffic_lights_position(NSWindow *window) {
    if (!window) {
        return;
    }
    NSButton *closeBtn = [window standardWindowButton:NSWindowCloseButton];
    NSButton *miniBtn = [window standardWindowButton:NSWindowMiniaturizeButton];
    NSButton *zoomBtn = [window standardWindowButton:NSWindowZoomButton];
    if (!closeBtn || !miniBtn || !zoomBtn) {
        return;
    }
    NSView *titlebarView = [closeBtn superview];
    NSView *titlebarContainer = [titlebarView superview];
    if (!titlebarView || !titlebarContainer) {
        return;
    }

    const CGFloat padX = 16.0;
    const CGFloat padY = 18.0;
    CGFloat buttonHeight = [closeBtn frame].size.height;
    if (buttonHeight <= 0.0) {
        buttonHeight = 14.0;
    }

    // 与 wry-0.57.0 inset_traffic_lights 严格一致：titleBarHeight = buttonHeight + y，且仅调整按钮 x 坐标，保留原生 y 坐标
    CGFloat titleBarHeight = buttonHeight + padY;
    NSRect containerFrame = [titlebarContainer frame];
    containerFrame.size.height = titleBarHeight;
    containerFrame.origin.y = [window frame].size.height - titleBarHeight;
    [titlebarContainer setFrame:containerFrame];

    CGFloat spaceBetween = [miniBtn frame].origin.x - [closeBtn frame].origin.x;
    if (spaceBetween < 16.0 || spaceBetween > 32.0) {
        spaceBetween = 20.0;
    }

    NSArray<NSButton *> *buttons = @[closeBtn, miniBtn, zoomBtn];
    for (NSUInteger i = 0; i < [buttons count]; i++) {
        NSButton *btn = buttons[i];
        [btn setHidden:NO];
        NSRect f = [btn frame];
        f.origin.x = padX + (CGFloat)i * spaceBetween;
        [btn setFrameOrigin:f.origin];
    }
}

static void apply_fullscreen_presentation_options(BOOL active) {
    if (!NSApp) {
        return;
    }
    if (active && [NSApp isActive]) {
        NSApplicationPresentationOptions opts =
            (NSApplicationPresentationAutoHideMenuBar | NSApplicationPresentationAutoHideDock);
        if ([NSApp presentationOptions] != opts) {
            [NSApp setPresentationOptions:opts];
        }
    } else {
        if ([NSApp presentationOptions] != NSApplicationPresentationDefault) {
            [NSApp setPresentationOptions:NSApplicationPresentationDefault];
        }
    }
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

static BOOL is_parent_fullscreen_active(NSWindow *parent) {
    if (!parent) {
        return NO;
    }
    if (g_legacy_fullscreen_active && parent == g_configured_main_window) {
        return YES;
    }
    return (([parent styleMask] & NSWindowStyleMaskFullScreen) != 0);
}

static void apply_mpv_window_corner_mask(NSWindow *parent, NSWindow *mpv_window, BOOL force) {
    if (!parent || !mpv_window) {
        return;
    }

    BOOL isFullScreen = is_parent_fullscreen_active(parent);
    CGFloat radius = isFullScreen ? 0.0 : detect_parent_corner_radius(parent);
    // 全屏态无圆角裁剪（radius == 0），设为不透明黑底以启用 WindowServer 遮挡剔除，避免每帧混合主屏底层桌面/后台窗口；
    // 窗口态必须保持 opaque = NO + clearColor，配合连续圆角 CALayer 杜绝窗口四角露黑直角。
    BOOL desiredOpaque = isFullScreen;
    NSColor *desiredBgColor = desiredOpaque ? [NSColor blackColor] : [NSColor clearColor];

    NSView *contentView = [mpv_window contentView];
    if (!contentView) {
        return;
    }
    CALayer *contentLayer = [contentView layer];
    NSUInteger subviewCount = [[contentView subviews] count];
    NSUInteger sublayerCount = contentLayer ? [[contentLayer sublayers] count] : NSUIntegerMax;
    NSSize contentSize = [contentView bounds].size;

    BOOL cacheMatches =
        !force &&
        contentLayer != nil &&
        [contentView wantsLayer] &&
        g_last_masked_mpv_window == mpv_window &&
        g_last_masked_fullscreen == isFullScreen &&
        fabs(g_last_masked_radius - radius) <= 0.01 &&
        g_last_masked_subview_count == subviewCount &&
        g_last_masked_sublayer_count == sublayerCount &&
        fabs(g_last_masked_size.width - contentSize.width) <= 0.5 &&
        fabs(g_last_masked_size.height - contentSize.height) <= 0.5 &&
        [mpv_window isOpaque] == desiredOpaque;
    if (cacheMatches) {
        return;
    }

    if ([mpv_window isOpaque] != desiredOpaque) {
        [mpv_window setOpaque:desiredOpaque];
    }
    if (![[mpv_window backgroundColor] isEqual:desiredBgColor]) {
        [mpv_window setBackgroundColor:desiredBgColor];
    }

    if (![contentView wantsLayer]) {
        [contentView setWantsLayer:YES];
    }
    contentLayer = [contentView layer];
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

    g_last_masked_mpv_window = mpv_window;
    g_last_masked_fullscreen = isFullScreen;
    g_last_masked_radius = radius;
    g_last_masked_subview_count = [[contentView subviews] count];
    g_last_masked_sublayer_count = [[contentLayer sublayers] count];
    g_last_masked_size = contentSize;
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

    // 透明 WebView 父窗体压在 mpv 视频窗体之上时，关闭父窗体阴影并将桌面投影交给底层的 mpv 窗体承担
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

static void handle_player_mouse_move_event(void) {
    if (!g_mouse_move_callback || !NSApp || ![NSApp isActive]) {
        return;
    }
    NSWindow *parent = g_parent_window;
    if (!parent || ![parent isVisible] || [parent isMiniaturized]) {
        return;
    }
    NSPoint loc = [NSEvent mouseLocation];
    if (!NSPointInRect(loc, [parent frame])) {
        return;
    }
    if (g_has_last_mouse_pos &&
        fabs(loc.x - g_last_mouse_x) < 1.0 &&
        fabs(loc.y - g_last_mouse_y) < 1.0) {
        return;
    }
    CFTimeInterval now = CACurrentMediaTime();
    if (g_last_mouse_emit_at > 0.0 && (now - g_last_mouse_emit_at) < 0.06) {
        return;
    }
    g_has_last_mouse_pos = YES;
    g_last_mouse_x = loc.x;
    g_last_mouse_y = loc.y;
    g_last_mouse_emit_at = now;
    g_mouse_move_callback((double)loc.x, (double)loc.y);
}

static void stop_monitoring_player_mouse_move(void) {
    if (g_local_mouse_move_monitor) {
        [NSEvent removeMonitor:g_local_mouse_move_monitor];
        g_local_mouse_move_monitor = nil;
    }
    if (g_global_mouse_move_monitor) {
        [NSEvent removeMonitor:g_global_mouse_move_monitor];
        g_global_mouse_move_monitor = nil;
    }
    g_has_last_mouse_pos = NO;
    g_last_mouse_x = 0.0;
    g_last_mouse_y = 0.0;
    g_last_mouse_emit_at = 0.0;
}

static void start_monitoring_player_mouse_move(void) {
    if (!g_local_mouse_move_monitor) {
        g_local_mouse_move_monitor = [NSEvent
            addLocalMonitorForEventsMatchingMask:NSEventMaskMouseMoved
                                         handler:^NSEvent * _Nullable(NSEvent *event) {
            handle_player_mouse_move_event();
            return event;
        }];
    }
    if (!g_global_mouse_move_monitor) {
        g_global_mouse_move_monitor = [NSEvent
            addGlobalMonitorForEventsMatchingMask:NSEventMaskMouseMoved
                                          handler:^(__unused NSEvent *event) {
            handle_player_mouse_move_event();
        }];
    }
}

static void sync_mpv_window(BOOL forceReorder) {
    BOOL shouldReorderNotch = forceReorder;
    if (g_parent_window && g_mpv_window) {
        NSRect targetFrame = [g_parent_window frame];
        BOOL frameChanged = !NSEqualRects([g_mpv_window frame], targetFrame);
        if (frameChanged) {
            [g_mpv_window setFrame:targetFrame display:YES];
        }
        BOOL parentChanged = ([g_mpv_window parentWindow] != g_parent_window);
        BOOL levelChanged = ([g_mpv_window level] != [g_parent_window level]);
        BOOL currentFs = is_parent_fullscreen_active(g_parent_window);
        BOOL fsChanged = (currentFs != g_last_sync_fullscreen);
        g_last_sync_fullscreen = currentFs;

        BOOL forceMask = forceReorder || frameChanged || parentChanged || fsChanged;
        apply_mpv_window_corner_mask(g_parent_window, g_mpv_window, forceMask);
        sync_window_shadows();
        if (forceReorder || parentChanged || frameChanged || levelChanged || fsChanged) {
            reorder_mpv_window_below();
            shouldReorderNotch = YES;
        }
    }
    sync_notch_backdrop_window(g_configured_main_window, shouldReorderNotch);
}

static NSWindow *find_mpv_window(NSWindow *parent, NSString *title) {
    for (NSWindow *window in [NSApp windows]) {
        if (window == parent || window == g_notch_backdrop_window) {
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
        sync_mpv_window(YES);
    }];
    g_resize_observer =
        [center addObserverForName:NSWindowDidResizeNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_mpv_window(YES);
    }];
    g_move_observer =
        [center addObserverForName:NSWindowDidMoveNotification
                            object:parent
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        sync_mpv_window(YES);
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
        g_parent_had_shadow = g_legacy_fullscreen_active
            ? g_legacy_fs_saved_has_shadow
            : [parent hasShadow];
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
    [parent setAcceptsMouseMovedEvents:YES];
    observe_parent_window(parent);
    // 仅在应用处于前台激活态时挂载全局鼠标移动监听；失焦切至外接屏其他应用时自动暂停避免高频 Mach IPC 唤醒
    if ([NSApp isActive]) {
        start_monitoring_player_mouse_move();
    } else {
        stop_monitoring_player_mouse_move();
    }
    sync_mpv_window(YES);

    if ([NSApp isActive]) {
        [parent makeKeyAndOrderFront:nil];
    }
    ensure_webview_first_responder(parent);

    // 实时同步已由 NSWindow/NSApplication 通知即时驱动；低频 1Hz 兜底巡检且内部严格脏检查，稳态下零 WindowServer 事务
    if (!g_sync_timer) {
        g_sync_timer = [NSTimer scheduledTimerWithTimeInterval:1.0
                                                       repeats:YES
                                                         block:^(__unused NSTimer *timer) {
            sync_mpv_window(NO);
        }];
    }

    return 1;
}

void nocta_detach_mpv_window(void) {
    [g_sync_timer invalidate];
    g_sync_timer = nil;
    stop_observing_parent_window();
    stop_monitoring_player_mouse_move();
    reset_mpv_corner_mask_cache();

    if (g_mpv_window) {
        [g_mpv_window setHasShadow:NO];
        if (g_parent_window) {
            [g_parent_window removeChildWindow:g_mpv_window];
        }
        [g_mpv_window orderOut:nil];
    }

    if (g_parent_window && g_parent_shadow_captured) {
        BOOL restoreShadow = g_legacy_fullscreen_active ? NO : g_parent_had_shadow;
        [g_parent_window setHasShadow:restoreShadow];
        [g_parent_window invalidateShadow];
    }
    g_parent_shadow_captured = NO;
    g_last_sync_fullscreen = NO;

    g_parent_window = nil;
    g_mpv_window = nil;
    sync_notch_backdrop_window(g_configured_main_window, YES);
}

void nocta_register_fullscreen_callback(NoctaFullscreenCallback cb) {
    g_fullscreen_callback = cb;
}

void nocta_register_mouse_move_callback(NoctaMouseMoveCallback cb) {
    g_mouse_move_callback = cb;
}

int nocta_is_legacy_fullscreen(void *window_ptr) {
    (void)window_ptr;
    return atomic_load(&g_legacy_fullscreen_atomic) != 0 ? 1 : 0;
}

int nocta_set_legacy_fullscreen(void *window_ptr, int fullscreen) {
    if (!window_ptr) {
        return g_legacy_fullscreen_active ? 1 : 0;
    }
    NSWindow *window = (__bridge NSWindow *)window_ptr;
    BOOL targetFs = (fullscreen != 0);

    if (g_legacy_fs_transitioning) {
        return g_legacy_fullscreen_active ? 1 : 0;
    }
    if (g_legacy_fullscreen_active == targetFs) {
        if (targetFs) {
            apply_fullscreen_presentation_options(YES);
            NSRect targetFrame = target_legacy_fullscreen_frame(window);
            if (!NSEqualRects([window frame], targetFrame)) {
                [window setFrame:targetFrame display:YES animate:NO];
            }
            sync_mpv_window(YES);
            ensure_webview_first_responder(window);
        }
        return g_legacy_fullscreen_active ? 1 : 0;
    }

    g_legacy_fs_transitioning = YES;

    if (targetFs) {
        if ([window isMiniaturized]) {
            [window deminiaturize:nil];
        }

        // 记录窗口态完整几何、层级（含窗口置顶 Pin 状态）与样式快照
        g_legacy_fs_saved_frame = [window frame];
        g_legacy_fs_saved_style_mask = [window styleMask];
        g_legacy_fs_saved_min_size = [window minSize];
        g_legacy_fs_saved_max_size = [window maxSize];
        g_legacy_fs_saved_movable = [window isMovable];
        g_legacy_fs_saved_titlebar_transparent = [window titlebarAppearsTransparent];
        g_legacy_fs_saved_title_visibility = [window titleVisibility];
        g_legacy_fs_saved_level = [window level];
        g_legacy_fs_level_captured = YES;
        g_legacy_fs_saved_has_shadow = g_parent_shadow_captured
            ? g_parent_had_shadow
            : [window hasShadow];

        g_legacy_fullscreen_active = YES;
        atomic_store(&g_legacy_fullscreen_atomic, 1);

        NSRect fsFrame = target_legacy_fullscreen_frame(window);
        NSView *contentView = [window contentView];

        // 切换为 Borderless 彻底移除 macOS 11+ 系统强制窗口圆角遮罩与红黄绿交通灯
        [window setStyleMask:NSWindowStyleMaskBorderless];
        [window setAcceptsMouseMovedEvents:YES];
        if (contentView && [window contentView] != contentView) {
            [window setContentView:contentView];
        }
        [window setOpaque:NO];
        [window setBackgroundColor:[NSColor clearColor]];
        [window setMovable:NO];
        [window setMinSize:NSMakeSize(0.0, 0.0)];
        // 全屏态降为 Normal level，确保 Cmd+Tab 切至其他应用时正常让出前台
        [window setLevel:NSNormalWindowLevel];

        if (!g_mpv_window && [window hasShadow]) {
            [window setHasShadow:NO];
            [window invalidateShadow];
        }

        apply_fullscreen_presentation_options(YES);
        [window setFrame:fsFrame display:YES animate:NO];
        if (contentView) {
            [contentView setFrame:NSMakeRect(0.0, 0.0, fsFrame.size.width, fsFrame.size.height)];
        }

        sync_mpv_window(YES);
        if ([NSApp isActive]) {
            [window makeKeyAndOrderFront:nil];
        }
        ensure_webview_first_responder(window);
    } else {
        g_legacy_fullscreen_active = NO;
        atomic_store(&g_legacy_fullscreen_atomic, 0);

        hide_notch_backdrop_window();
        apply_fullscreen_presentation_options(NO);
        // 退回窗口态前立即恢复透明背景与圆角遮罩，避免缩放首帧露出黑色直角
        if (g_mpv_window) {
            apply_mpv_window_corner_mask(window, g_mpv_window, YES);
        }

        NSView *contentView = [window contentView];
        NSWindowStyleMask restoreMask = g_legacy_fs_saved_style_mask != 0
            ? (g_legacy_fs_saved_style_mask & ~NSWindowStyleMaskFullScreen)
            : (NSWindowStyleMaskTitled |
               NSWindowStyleMaskClosable |
               NSWindowStyleMaskMiniaturizable |
               NSWindowStyleMaskResizable |
               NSWindowStyleMaskFullSizeContentView);

        [window setStyleMask:restoreMask];
        [window setAcceptsMouseMovedEvents:YES];
        if (contentView && [window contentView] != contentView) {
            [window setContentView:contentView];
        }
        // 重新确认 FullScreenPrimary，确保重建的绿色交通灯保留全屏双箭头图标
        NSWindowCollectionBehavior behavior = [window collectionBehavior];
        if ((behavior & NSWindowCollectionBehaviorFullScreenPrimary) == 0) {
            [window setCollectionBehavior:(behavior | NSWindowCollectionBehaviorFullScreenPrimary)];
        }

        [window setTitlebarAppearsTransparent:g_legacy_fs_saved_titlebar_transparent];
        [window setTitleVisibility:g_legacy_fs_saved_title_visibility];
        [window setOpaque:NO];
        [window setBackgroundColor:[NSColor clearColor]];
        [window setMovable:g_legacy_fs_saved_movable];
        [window setMinSize:g_legacy_fs_saved_min_size];
        [window setMaxSize:g_legacy_fs_saved_max_size];
        if (g_legacy_fs_level_captured) {
            [window setLevel:g_legacy_fs_saved_level];
            g_legacy_fs_level_captured = NO;
        }

        NSRect safeRestoreFrame = sanitize_restored_window_frame(g_legacy_fs_saved_frame, window);
        [window setFrame:safeRestoreFrame display:YES animate:NO];
        if (contentView) {
            [contentView setFrame:NSMakeRect(
                0.0,
                0.0,
                safeRestoreFrame.size.width,
                safeRestoreFrame.size.height
            )];
        }
        restore_overlay_traffic_lights_position(window);

        if (g_mpv_window) {
            sync_mpv_window(YES);
        } else {
            [window setHasShadow:g_legacy_fs_saved_has_shadow];
            [window invalidateShadow];
        }

        if ([NSApp isActive]) {
            [window makeKeyAndOrderFront:nil];
        }
        ensure_webview_first_responder(window);
    }

    g_legacy_fs_transitioning = NO;

    if (g_fullscreen_callback) {
        g_fullscreen_callback(g_legacy_fullscreen_active ? 1 : 0);
    }

    return g_legacy_fullscreen_active ? 1 : 0;
}

void nocta_configure_main_window(void *window_ptr) {
    if (!window_ptr) {
        return;
    }

    NSWindow *window = (__bridge NSWindow *)window_ptr;
    g_configured_main_window = window;
    [window setAcceptsMouseMovedEvents:YES];

    // 保留 FullScreenPrimary 使左上角绿灯呈现原生全屏双箭头图标，同时拦截 toggleFullScreen: 路由至传统无边框全屏
    NSWindowCollectionBehavior behavior = [window collectionBehavior];
    if ((behavior & NSWindowCollectionBehaviorFullScreenPrimary) == 0) {
        [window setCollectionBehavior:(behavior | NSWindowCollectionBehaviorFullScreenPrimary)];
    }
    nocta_install_main_window_fullscreen_hook(window);

    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    NSOperationQueue *queue = [NSOperationQueue mainQueue];

    if (g_main_become_key_observer) {
        [center removeObserver:g_main_become_key_observer];
        g_main_become_key_observer = nil;
    }
    if (g_app_become_active_observer) {
        [center removeObserver:g_app_become_active_observer];
        g_app_become_active_observer = nil;
    }
    if (g_app_resign_active_observer) {
        [center removeObserver:g_app_resign_active_observer];
        g_app_resign_active_observer = nil;
    }
    if (g_screen_params_observer) {
        [center removeObserver:g_screen_params_observer];
        g_screen_params_observer = nil;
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

    g_main_become_key_observer =
        [center addObserverForName:NSWindowDidBecomeKeyNotification
                            object:window
                             queue:queue
                        usingBlock:restoreFocusBlock];

    // Cmd+Tab 或点击外接屏其他应用时，暂停全局鼠标移动监听并恢复系统默认菜单栏与 Dock；
    // 切回 Nocta 时重新恢复鼠标唤醒与全屏沉浸态。
    g_app_resign_active_observer =
        [center addObserverForName:NSApplicationDidResignActiveNotification
                            object:NSApp
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        stop_monitoring_player_mouse_move();
        if (g_legacy_fullscreen_active) {
            apply_fullscreen_presentation_options(NO);
        }
    }];

    g_app_become_active_observer =
        [center addObserverForName:NSApplicationDidBecomeActiveNotification
                            object:NSApp
                             queue:queue
                        usingBlock:^(NSNotification *note) {
        if (g_parent_window && g_mpv_window) {
            start_monitoring_player_mouse_move();
        }
        if (g_legacy_fullscreen_active) {
            apply_fullscreen_presentation_options(YES);
            sync_mpv_window(YES);
        }
        restoreFocusBlock(note);
    }];

    // 外接显示器插拔或分辨率变化时自动贴合最新屏幕尺寸并刷新刘海屏黑底条
    g_screen_params_observer =
        [center addObserverForName:NSApplicationDidChangeScreenParametersNotification
                            object:NSApp
                             queue:queue
                        usingBlock:^(__unused NSNotification *note) {
        NSWindow *strongWindow = weakWindow;
        if (g_legacy_fullscreen_active && strongWindow) {
            NSRect fsFrame = target_legacy_fullscreen_frame(strongWindow);
            [strongWindow setFrame:fsFrame display:YES animate:NO];
            NSView *cv = [strongWindow contentView];
            if (cv) {
                [cv setFrame:NSMakeRect(0.0, 0.0, fsFrame.size.width, fsFrame.size.height)];
            }
            sync_mpv_window(YES);
        }
    }];

    restoreFocusBlock(nil);
}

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
