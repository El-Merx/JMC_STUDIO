cmake_minimum_required(VERSION 3.19)
cmake_policy(SET CMP0091 NEW)
project(jmc_audio_engine LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# Static MSVC CRT (/MT) so native binaries run on any Windows x64 PC without VC++ redistributable issues
if(MSVC)
  set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
  add_compile_options(/utf-8 /W3 /EHsc)
  add_compile_definitions(_CRT_SECURE_NO_WARNINGS NOMINMAX WIN32_LEAN_AND_MEAN)
endif()

include(FetchContent)

# Steinberg VST3 SDK >= 3.8.0 (MIT License) — hosting layer only (sdk_hosting)
set(SMTG_USE_STATIC_CRT ON CACHE BOOL "" FORCE)
set(SMTG_ENABLE_VST3_PLUGIN_EXAMPLES OFF CACHE BOOL "" FORCE)
set(SMTG_ENABLE_VST3_HOSTING_EXAMPLES OFF CACHE BOOL "" FORCE)
set(SMTG_CREATE_PLUGIN_LINK OFF CACHE BOOL "" FORCE)
set(SMTG_RUN_VST_VALIDATOR OFF CACHE BOOL "" FORCE)
set(SMTG_ENABLE_VSTGUI_SUPPORT OFF CACHE BOOL "" FORCE)
set(SMTG_ENABLE_AUV2_BUILDS OFF CACHE BOOL "" FORCE)
set(SMTG_ENABLE_AAX_SDK OFF CACHE BOOL "" FORCE)
set(SMTG_ENABLE_TARGET_VARS_LOG OFF CACHE BOOL "" FORCE)

FetchContent_Declare(
  vst3sdk
  GIT_REPOSITORY https://github.com/steinbergmedia/vst3sdk.git
  GIT_TAG v3.8.1_build_84
  GIT_SHALLOW TRUE
  GIT_SUBMODULES "cmake;base;pluginterfaces;public.sdk"
)
FetchContent_MakeAvailable(vst3sdk)

set(JMC_OUT ${CMAKE_CURRENT_SOURCE_DIR}/../bin CACHE PATH "Output dir for ATLAS native binaries")

if(WIN32)
  set(SMTG_MODULE_PLATFORM_SRC ${vst3sdk_SOURCE_DIR}/public.sdk/source/vst/hosting/module_win32.cpp)
else()
  set(SMTG_MODULE_PLATFORM_SRC ${vst3sdk_SOURCE_DIR}/public.sdk/source/vst/hosting/module_linux.cpp)
endif()

# Unified VST3 Host static library (single instance per plugin: IComponent + IAudioProcessor + IEditController)
add_library(jmc_vst3_unified STATIC
  vst3_ui_thread.cpp
  vst3_unified_instance.cpp
  ${SMTG_MODULE_PLATFORM_SRC}
  ${vst3sdk_SOURCE_DIR}/public.sdk/source/vst/hosting/plugprovider.cpp
  ${vst3sdk_SOURCE_DIR}/public.sdk/source/common/memorystream.cpp
)
target_include_directories(jmc_vst3_unified PUBLIC
  ${CMAKE_CURRENT_SOURCE_DIR}
  ${vst3sdk_SOURCE_DIR}
)
target_link_libraries(jmc_vst3_unified PUBLIC sdk_hosting)
if(WIN32)
  target_link_libraries(jmc_vst3_unified PUBLIC ole32 oleaut32 user32 gdi32 avrt shell32 uuid)
else()
  target_link_libraries(jmc_vst3_unified PUBLIC dl pthread)
endif()

# Out-of-process VST3 scanner binary (strictly isolated from audio engine)
add_executable(jmc-vst3-scanner
  scanner_main.cpp
  ${SMTG_MODULE_PLATFORM_SRC}
)
target_link_libraries(jmc-vst3-scanner PRIVATE sdk_hosting)
if(WIN32)
  target_link_libraries(jmc-vst3-scanner PRIVATE ole32 shell32 uuid)
  if(MINGW)
    target_link_libraries(jmc-vst3-scanner PRIVATE -static)
  endif()
else()
  target_link_libraries(jmc-vst3-scanner PRIVATE dl pthread)
endif()
set_target_properties(jmc-vst3-scanner PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT}
  RUNTIME_OUTPUT_DIRECTORY_RELEASE ${JMC_OUT}
  RUNTIME_OUTPUT_DIRECTORY_DEBUG ${JMC_OUT}
)

# Unified VST3 real plugin verification runner (T-01)
add_executable(jmc-vst3-unified-test vst3_unified_test.cpp)
target_link_libraries(jmc-vst3-unified-test PRIVATE jmc_vst3_unified)
if(WIN32 AND MINGW)
  target_link_libraries(jmc-vst3-unified-test PRIVATE -static)
endif()
set_target_properties(jmc-vst3-unified-test PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT}
  RUNTIME_OUTPUT_DIRECTORY_RELEASE ${JMC_OUT}
  RUNTIME_OUTPUT_DIRECTORY_DEBUG ${JMC_OUT}
)

# Unified C++ Audio Engine binary (ATLAS 4.0: ASIO/WASAPI + WinMM MIDI + AudioGraph + Buses + VST3 + PDC + DRY Capture + Offline Bounce)
add_executable(jmc-audio-engine
  audio_graph.cpp
  win_audio_driver.cpp
  engine_main.cpp
)
target_link_libraries(jmc-audio-engine PRIVATE jmc_vst3_unified)
if(WIN32)
  target_link_libraries(jmc-audio-engine PRIVATE winmm propsys advapi32 ole32 oleaut32 uuid avrt)
  if(MINGW)
    target_link_libraries(jmc-audio-engine PRIVATE -static)
  endif()
endif()
set_target_properties(jmc-audio-engine PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT}
  RUNTIME_OUTPUT_DIRECTORY_RELEASE ${JMC_OUT}
  RUNTIME_OUTPUT_DIRECTORY_DEBUG ${JMC_OUT}
)

# Isolated D3D11 compositor, no graphics dependencies on the audio executable.
if(WIN32 AND MSVC)
  add_executable(jmc-video-compositor video_compositor_main.cpp)
  target_link_libraries(jmc-video-compositor PRIVATE d3d11 d3dcompiler)
  set_target_properties(jmc-video-compositor PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT}
    RUNTIME_OUTPUT_DIRECTORY_RELEASE ${JMC_OUT}
    RUNTIME_OUTPUT_DIRECTORY_DEBUG ${JMC_OUT})
endif()
