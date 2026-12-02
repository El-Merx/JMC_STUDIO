cmake_minimum_required(VERSION 3.19)
project(jmc_audio_engine LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

include(FetchContent)

# Steinberg VST3 SDK >= 3.8.0 (MIT License) — hosting layer only (sdk_hosting)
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
  target_link_libraries(jmc_vst3_unified PUBLIC ole32 user32 gdi32 avrt shell32 uuid)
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
    target_link_libraries(jmc-vst3-scanner PRIVATE -static-libgcc -static-libstdc++)
  endif()
else()
  target_link_libraries(jmc-vst3-scanner PRIVATE dl pthread)
endif()
set_target_properties(jmc-vst3-scanner PROPERTIES RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT})

# Unified VST3 real plugin verification runner (Fase 2 Gate / T-01)
add_executable(jmc-vst3-unified-test vst3_unified_test.cpp)
target_link_libraries(jmc-vst3-unified-test PRIVATE jmc_vst3_unified)
if(WIN32 AND MINGW)
  target_link_libraries(jmc-vst3-unified-test PRIVATE -static-libgcc -static-libstdc++)
endif()
set_target_properties(jmc-vst3-unified-test PROPERTIES RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT})

# Unified C++ Audio Engine binary (Fase 3: ASIO/WASAPI + AudioGraph + Vst3UnifiedInstance + PDC + DRY Capture + Offline Bounce)
add_executable(jmc-audio-engine
  audio_graph.cpp
  engine_main.cpp
)
target_link_libraries(jmc-audio-engine PRIVATE jmc_vst3_unified)
if(WIN32)
  target_link_libraries(jmc-audio-engine PRIVATE winmm propsys)
  if(MINGW)
    target_link_libraries(jmc-audio-engine PRIVATE -static-libgcc -static-libstdc++)
  endif()
endif()
set_target_properties(jmc-audio-engine PROPERTIES RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT})
