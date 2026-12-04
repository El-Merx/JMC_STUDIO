cmake_minimum_required(VERSION 3.16)
project(jmc_vst3 LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

# Steinberg pluginterfaces (MIT, vendored at v3.8.1_build_84)
add_library(vst3_interfaces STATIC
  common/vst_iids.cpp
  pluginterfaces/base/funknown.cpp
  pluginterfaces/base/coreiids.cpp
  pluginterfaces/base/conststringtable.cpp
  pluginterfaces/base/ustring.cpp)
target_include_directories(vst3_interfaces PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})

set(JMC_OUT ${CMAKE_CURRENT_SOURCE_DIR}/../bin CACHE PATH "output dir for jmc-vst3-host")
add_executable(jmc-vst3-host host/main.cpp $<$<BOOL:${WIN32}>:host/host_gui_win32.cpp>)
target_link_libraries(jmc-vst3-host PRIVATE vst3_interfaces)
if(NOT WIN32)
  target_link_libraries(jmc-vst3-host PRIVATE dl pthread)
endif()
if(WIN32)
  target_link_libraries(jmc-vst3-host PRIVATE shell32 user32 gdi32 ole32)
  if(MINGW)
    target_link_libraries(jmc-vst3-host PRIVATE -static)
  endif()
endif()
set_target_properties(jmc-vst3-host PROPERTIES RUNTIME_OUTPUT_DIRECTORY ${JMC_OUT})

foreach(p channel_fx poly_synth fault_plugin latency_test_plugin)
  add_library(${p} MODULE plugins/${p}.cpp)
  target_include_directories(${p} PRIVATE plugins)
  target_link_libraries(${p} PRIVATE vst3_interfaces)
  set_target_properties(${p} PROPERTIES PREFIX "")
  if(WIN32)
    target_link_libraries(${p} PRIVATE user32 gdi32)
    if(MINGW)
      target_link_libraries(${p} PRIVATE -static)
    endif()
  endif()
endforeach()

# VST3 bundle layout: <Name>.vst3/Contents/<arch>/<Name>.(so|vst3)
set(BUNDLES ${CMAKE_CURRENT_SOURCE_DIR}/bundles)
function(jmc_bundle target name)
  set(bundleRoot "${BUNDLES}")
  if(ARGC GREATER 2)
    set(bundleRoot "${ARGV2}")
  endif()
  if(WIN32)
    set(arch x86_64-win)
    set(ext vst3)
  else()
    set(arch x86_64-linux)
    set(ext so)
  endif()
  set_target_properties(${target} PROPERTIES
    OUTPUT_NAME ${name}
    SUFFIX ".${ext}"
    LIBRARY_OUTPUT_DIRECTORY ${bundleRoot}/${name}.vst3/Contents/${arch}
    RUNTIME_OUTPUT_DIRECTORY ${bundleRoot}/${name}.vst3/Contents/${arch})
endfunction()
jmc_bundle(channel_fx JMC_Reference_ChannelFX)
jmc_bundle(poly_synth JMC_Reference_PolySynth)
jmc_bundle(fault_plugin JMC_Fault_Test_Plugin)

# Test-only: never added to production bundles or installer payload.
jmc_bundle(latency_test_plugin JMC_Latency_Test_Plugin "${CMAKE_CURRENT_SOURCE_DIR}/test-bundles")
